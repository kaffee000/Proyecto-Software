-- Migración consolidada:
-- 1. Soporte opcional de cuotas por actividad y pasarela Webpay Plus (Transbank).
-- 2. Endurecimiento de seguridad de pagos (ON DELETE RESTRICT, reclamos atómicos, reembolso >= 48h, estados seguros).
-- 3. Protección de columnas sensibles de public.vecinos, verificación de disponibilidad solo service_role y tabla public.app_sessions.

-- ============================================================================
-- 1. CUOTAS EN ACTIVIDADES Y TABLA PAGOS_INSCRIPCION
-- ============================================================================

alter table public.actividades
    add column if not exists requiere_pago boolean not null default false,
    add column if not exists monto_cuota integer not null default 0;

do $$
begin
    if not exists (
        select 1
        from pg_constraint
        where conname = 'actividades_cuota_coherente'
          and conrelid = 'public.actividades'::regclass
    ) then
        alter table public.actividades
            add constraint actividades_cuota_coherente
            check ((not requiere_pago and monto_cuota = 0) or (requiere_pago and monto_cuota >= 50));
    end if;
end;
$$;

grant insert (requiere_pago, monto_cuota)
    on table public.actividades to authenticated;

grant update (requiere_pago, monto_cuota)
    on table public.actividades to authenticated;

create table if not exists public.pagos_inscripcion (
    id uuid primary key default gen_random_uuid(),
    actividad_id uuid not null references public.actividades (id) on delete restrict,
    user_id uuid not null references auth.users (id) on delete restrict,
    buy_order text not null unique,
    session_id text not null,
    token_ws text unique,
    monto integer not null check (monto >= 50),
    estado text not null default 'iniciado'
        check (estado in (
            'iniciado',
            'pendiente',
            'confirmando',
            'autorizado',
            'rechazado',
            'anulado_usuario',
            'expirado',
            'error_inicio',
            'reembolso_en_curso',
            'reembolsado',
            'requiere_reembolso_manual'
        )),
    cupo_reservado boolean not null default true,
    expira_at timestamptz not null,
    authorization_code text,
    payment_type_code text,
    installments_number integer,
    card_last4 text,
    response_code integer,
    vci text,
    transaction_date timestamptz,
    reembolsado_at timestamptz,
    reembolso_tipo text,
    reembolso_codigo text,
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
);

-- Si la tabla ya existía de una versión previa, asegurar restricción CHECK y llaves foráneas ON DELETE RESTRICT.
do $$
declare
    v_conname text;
begin
    for v_conname in
        select c.conname
        from pg_constraint c
        where c.conrelid = 'public.pagos_inscripcion'::regclass
          and c.contype = 'c'
          and pg_get_constraintdef(c.oid) like '%estado%'
    loop
        execute format('alter table public.pagos_inscripcion drop constraint %I', v_conname);
    end loop;

    alter table public.pagos_inscripcion
        add constraint pagos_inscripcion_estado_valido
        check (estado in (
            'iniciado',
            'pendiente',
            'confirmando',
            'autorizado',
            'rechazado',
            'anulado_usuario',
            'expirado',
            'error_inicio',
            'reembolso_en_curso',
            'reembolsado',
            'requiere_reembolso_manual'
        ));
end;
$$;

do $$
declare
    v_conname text;
begin
    for v_conname in
        select c.conname
        from pg_constraint c
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any(c.conkey)
        where c.conrelid = 'public.pagos_inscripcion'::regclass
          and c.contype = 'f'
          and a.attname in ('actividad_id', 'user_id')
    loop
        execute format('alter table public.pagos_inscripcion drop constraint %I', v_conname);
    end loop;

    alter table public.pagos_inscripcion
        add constraint pagos_inscripcion_actividad_id_fkey
        foreign key (actividad_id) references public.actividades (id) on delete restrict;

    alter table public.pagos_inscripcion
        add constraint pagos_inscripcion_user_id_fkey
        foreign key (user_id) references auth.users (id) on delete restrict;
end;
$$;

create index if not exists pagos_inscripcion_actividad_user_idx
    on public.pagos_inscripcion (actividad_id, user_id, created_at desc);

create index if not exists pagos_inscripcion_expirados_idx
    on public.pagos_inscripcion (expira_at)
    where cupo_reservado = true and estado in ('iniciado', 'pendiente');

alter table public.pagos_inscripcion enable row level security;
revoke all on table public.pagos_inscripcion from anon, authenticated;
grant select on table public.pagos_inscripcion to authenticated;
grant select, insert, update on table public.pagos_inscripcion to service_role;

drop policy if exists "Vecinos consultan sus pagos" on public.pagos_inscripcion;
create policy "Vecinos consultan sus pagos"
    on public.pagos_inscripcion
    for select
    to authenticated
    using ((select auth.uid()) = user_id);

alter table public.inscripciones
    add column if not exists pago_id uuid unique references public.pagos_inscripcion (id) on delete set null;

-- ============================================================================
-- 2. FUNCIONES DE INSCRIPCIÓN, PAGOS WEBPAY Y REEMBOLSOS (VERSIÓN ENDURECIDA)
-- ============================================================================

-- Inscripción gratuita: rechaza actividades que requieren pago.
create or replace function public.inscribir_en_actividad(p_actividad_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_user_id uuid := auth.uid();
    v_nombre text;
    v_cupos_disponibles integer;
    v_estado text;
    v_requiere_pago boolean;
    v_monto_cuota integer;
begin
    if v_user_id is null then
        return pg_catalog.jsonb_build_object('status', 'no_autenticado');
    end if;

    select a.nombre, a.estado, a.requiere_pago, a.monto_cuota
    into v_nombre, v_estado, v_requiere_pago, v_monto_cuota
    from public.actividades a
    where a.id = p_actividad_id
    for update;

    if not found then
        return pg_catalog.jsonb_build_object('status', 'actividad_no_encontrada');
    end if;

    if exists (
        select 1 from public.inscripciones
        where actividad_id = p_actividad_id and user_id = v_user_id
    ) then
        return pg_catalog.jsonb_build_object('status', 'duplicada');
    end if;

    if v_estado <> 'activo' then
        return pg_catalog.jsonb_build_object('status', 'inscripcion_cerrada');
    end if;

    if v_requiere_pago or v_monto_cuota > 0 then
        return pg_catalog.jsonb_build_object('status', 'requiere_pago', 'monto', v_monto_cuota);
    end if;

    begin
        update public.actividades
        set cupos_ocupados = cupos_ocupados + 1
        where id = p_actividad_id
          and estado = 'activo'
          and cupos_ocupados < cupos_totales
        returning nombre, cupos_totales - cupos_ocupados
        into v_nombre, v_cupos_disponibles;

        if not found then
            return pg_catalog.jsonb_build_object('status', 'sin_cupos');
        end if;

        insert into public.inscripciones (actividad_id, user_id)
        values (p_actividad_id, v_user_id);
    exception
        when unique_violation then
            return pg_catalog.jsonb_build_object('status', 'duplicada');
    end;

    return pg_catalog.jsonb_build_object(
        'status', 'confirmada',
        'actividad', v_nombre,
        'cupos_disponibles', v_cupos_disponibles
    );
end;
$$;

-- Reserva temporal de cupo al iniciar pago en Webpay (10 minutos por defecto).
create or replace function public.iniciar_pago_inscripcion(
    p_actividad_id uuid,
    p_user_id uuid,
    p_buy_order text,
    p_session_id text,
    p_minutos_reserva integer default 10
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_nombre text;
    v_estado text;
    v_requiere_pago boolean;
    v_monto_cuota integer;
    v_cupos_totales integer;
    v_cupos_ocupados integer;
    v_pago_activo record;
    v_pago_id uuid;
    v_expira_at timestamptz;
    v_minutos integer := greatest(1, least(coalesce(p_minutos_reserva, 10), 60));
begin
    if p_user_id is null or p_actividad_id is null or p_buy_order is null or p_session_id is null then
        return pg_catalog.jsonb_build_object('status', 'solicitud_no_valida');
    end if;

    select a.nombre, a.estado, a.requiere_pago, a.monto_cuota, a.cupos_totales, a.cupos_ocupados
    into v_nombre, v_estado, v_requiere_pago, v_monto_cuota, v_cupos_totales, v_cupos_ocupados
    from public.actividades a
    where a.id = p_actividad_id
    for update;

    if not found then
        return pg_catalog.jsonb_build_object('status', 'actividad_no_encontrada');
    end if;

    if exists (
        select 1 from public.inscripciones i
        where i.actividad_id = p_actividad_id and i.user_id = p_user_id
    ) then
        return pg_catalog.jsonb_build_object('status', 'duplicada');
    end if;

    if v_estado <> 'activo' then
        return pg_catalog.jsonb_build_object('status', 'inscripcion_cerrada');
    end if;

    if not v_requiere_pago or v_monto_cuota < 50 then
        return pg_catalog.jsonb_build_object('status', 'actividad_gratuita');
    end if;

    select p.id, p.buy_order, p.expira_at
    into v_pago_activo
    from public.pagos_inscripcion p
    where p.actividad_id = p_actividad_id
      and p.user_id = p_user_id
      and p.cupo_reservado = true
      and p.estado in ('iniciado', 'pendiente')
      and p.expira_at > now()
    order by p.created_at desc
    limit 1;

    if found then
        return pg_catalog.jsonb_build_object(
            'status', 'pago_en_curso',
            'buy_order', v_pago_activo.buy_order,
            'expira_at', v_pago_activo.expira_at
        );
    end if;

    if v_cupos_ocupados >= v_cupos_totales then
        return pg_catalog.jsonb_build_object('status', 'sin_cupos');
    end if;

    update public.actividades
    set cupos_ocupados = cupos_ocupados + 1
    where id = p_actividad_id;

    v_expira_at := now() + pg_catalog.make_interval(mins => v_minutos);

    insert into public.pagos_inscripcion (
        actividad_id, user_id, buy_order, session_id, monto, estado, cupo_reservado, expira_at
    )
    values (
        p_actividad_id, p_user_id, p_buy_order, p_session_id, v_monto_cuota, 'iniciado', true, v_expira_at
    )
    returning id into v_pago_id;

    return pg_catalog.jsonb_build_object(
        'status', 'iniciado',
        'pago_id', v_pago_id,
        'monto', v_monto_cuota,
        'actividad', v_nombre,
        'expira_at', v_expira_at
    );
end;
$$;

create or replace function public.registrar_token_webpay(
    p_pago_id uuid,
    p_token_ws text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
    update public.pagos_inscripcion
    set token_ws = p_token_ws,
        estado = 'pendiente',
        updated_at = now()
    where id = p_pago_id
      and estado = 'iniciado';
end;
$$;

-- Evitar spam de notificaciones cuando se libera una reserva temporal impaga.
create or replace function public.notificar_favoritos_cupo_liberado()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_omitir boolean := coalesce(
        nullif(pg_catalog.current_setting('muni.omitir_notificacion_cupo', true), ''),
        'false'
    ) = 'true';
    v_usuario_excluido uuid := coalesce(
        nullif(pg_catalog.current_setting('muni.no_notificar_user_id', true), '')::uuid,
        auth.uid()
    );
begin
    if v_omitir then
        return new;
    end if;

    if old.estado = 'activo'
       and new.estado = 'activo'
       and old.cupos_ocupados >= old.cupos_totales
       and new.cupos_ocupados < new.cupos_totales then
        insert into public.notificaciones_cupo (actividad_id, user_id)
        select new.id, f.user_id
        from public.actividad_favoritos f
        join public.vecinos v on v.user_id = f.user_id and v.correo_verificado
        where f.actividad_id = new.id
          and f.user_id is distinct from v_usuario_excluido
          and not exists (
              select 1
              from public.inscripciones i
              where i.actividad_id = new.id
                and i.user_id = f.user_id
          );
    end if;

    return new;
end;
$$;

-- Reclamo atómico antes de llamar a tx.commit(token_ws) para evitar doble commit concurrente.
create or replace function public.reclamar_confirmacion_pago(p_token_ws text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_pago record;
begin
    if p_token_ws is null or length(p_token_ws) < 8 or length(p_token_ws) > 128 then
        return pg_catalog.jsonb_build_object('status', 'pago_no_encontrado');
    end if;

    select *
    into v_pago
    from public.pagos_inscripcion p
    where p.token_ws = p_token_ws
    for update;

    if not found then
        return pg_catalog.jsonb_build_object('status', 'pago_no_encontrado');
    end if;

    if v_pago.estado = 'autorizado' then
        return pg_catalog.jsonb_build_object(
            'status', 'ya_confirmada',
            'pago_id', v_pago.id,
            'actividad_id', v_pago.actividad_id,
            'user_id', v_pago.user_id,
            'buy_order', v_pago.buy_order,
            'monto', v_pago.monto
        );
    end if;

    if v_pago.estado in ('rechazado', 'anulado_usuario', 'expirado', 'reembolsado', 'requiere_reembolso_manual') then
        return pg_catalog.jsonb_build_object(
            'status', 'estado_final',
            'estado', v_pago.estado,
            'pago_id', v_pago.id,
            'buy_order', v_pago.buy_order
        );
    end if;

    if v_pago.estado = 'confirmando' and v_pago.updated_at > now() - interval '2 minutes' then
        return pg_catalog.jsonb_build_object(
            'status', 'en_proceso',
            'pago_id', v_pago.id,
            'buy_order', v_pago.buy_order
        );
    end if;

    update public.pagos_inscripcion
    set estado = 'confirmando',
        updated_at = now()
    where id = v_pago.id;

    return pg_catalog.jsonb_build_object(
        'status', 'reclamado',
        'pago_id', v_pago.id,
        'actividad_id', v_pago.actividad_id,
        'user_id', v_pago.user_id,
        'buy_order', v_pago.buy_order,
        'session_id', v_pago.session_id,
        'monto', v_pago.monto,
        'cupo_reservado', v_pago.cupo_reservado,
        'expira_at', v_pago.expira_at
    );
end;
$$;

create or replace function public.confirmar_pago_inscripcion(
    p_token_ws text,
    p_datos jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_actividad_id uuid;
    v_pago record;
    v_nombre text;
    v_actividad_estado text;
    v_cupos_disponibles integer;
    v_installments integer := case
        when (p_datos->>'installments_number') ~ '^-?[0-9]+$' then (p_datos->>'installments_number')::integer
        else null
    end;
    v_response_code integer := case
        when (p_datos->>'response_code') ~ '^-?[0-9]+$' then (p_datos->>'response_code')::integer
        else null
    end;
    v_tx_date timestamptz := now();
begin
    begin
        if nullif(p_datos->>'transaction_date', '') is not null then
            v_tx_date := (p_datos->>'transaction_date')::timestamptz;
        end if;
    exception when others then
        v_tx_date := now();
    end;

    select p.actividad_id
    into v_actividad_id
    from public.pagos_inscripcion p
    where p.token_ws = p_token_ws;

    if not found then
        return pg_catalog.jsonb_build_object('status', 'pago_no_encontrado');
    end if;

    select a.nombre, a.estado, a.cupos_totales - a.cupos_ocupados
    into v_nombre, v_actividad_estado, v_cupos_disponibles
    from public.actividades a
    where a.id = v_actividad_id
    for update;

    select *
    into v_pago
    from public.pagos_inscripcion p
    where p.token_ws = p_token_ws
    for update;

    if v_pago.estado = 'autorizado' then
        return pg_catalog.jsonb_build_object(
            'status', 'ya_confirmada',
            'pago_id', v_pago.id,
            'actividad_id', v_pago.actividad_id,
            'user_id', v_pago.user_id,
            'buy_order', v_pago.buy_order,
            'monto', v_pago.monto,
            'actividad', v_nombre
        );
    end if;

    if v_pago.estado not in ('iniciado', 'pendiente', 'confirmando', 'expirado') then
        return pg_catalog.jsonb_build_object(
            'status', 'estado_no_valido',
            'estado', v_pago.estado,
            'pago_id', v_pago.id,
            'buy_order', v_pago.buy_order
        );
    end if;

    if v_actividad_estado <> 'activo' then
        if v_pago.cupo_reservado then
            perform pg_catalog.set_config('muni.omitir_notificacion_cupo', 'true', true);
            update public.actividades
            set cupos_ocupados = greatest(0, cupos_ocupados - 1)
            where id = v_actividad_id;
        end if;

        update public.pagos_inscripcion
        set estado = 'requiere_reembolso_manual',
            cupo_reservado = false,
            authorization_code = nullif(p_datos->>'authorization_code', ''),
            payment_type_code = nullif(p_datos->>'payment_type_code', ''),
            installments_number = v_installments,
            card_last4 = nullif(p_datos->>'card_last4', ''),
            response_code = v_response_code,
            vci = nullif(p_datos->>'vci', ''),
            transaction_date = v_tx_date,
            updated_at = now()
        where id = v_pago.id;

        return pg_catalog.jsonb_build_object(
            'status', 'sin_cupos_tardio',
            'pago_id', v_pago.id,
            'actividad_id', v_pago.actividad_id,
            'user_id', v_pago.user_id,
            'buy_order', v_pago.buy_order,
            'monto', v_pago.monto
        );
    end if;

    if not v_pago.cupo_reservado then
        update public.actividades
        set cupos_ocupados = cupos_ocupados + 1
        where id = v_actividad_id
          and estado = 'activo'
          and cupos_ocupados < cupos_totales
        returning cupos_totales - cupos_ocupados
        into v_cupos_disponibles;

        if not found then
            update public.pagos_inscripcion
            set estado = 'requiere_reembolso_manual',
                cupo_reservado = false,
                authorization_code = nullif(p_datos->>'authorization_code', ''),
                payment_type_code = nullif(p_datos->>'payment_type_code', ''),
                installments_number = v_installments,
                card_last4 = nullif(p_datos->>'card_last4', ''),
                response_code = v_response_code,
                vci = nullif(p_datos->>'vci', ''),
                transaction_date = v_tx_date,
                updated_at = now()
            where id = v_pago.id;

            return pg_catalog.jsonb_build_object(
                'status', 'sin_cupos_tardio',
                'pago_id', v_pago.id,
                'actividad_id', v_pago.actividad_id,
                'user_id', v_pago.user_id,
                'buy_order', v_pago.buy_order,
                'monto', v_pago.monto
            );
        end if;
    end if;

    update public.pagos_inscripcion
    set estado = 'autorizado',
        cupo_reservado = false,
        authorization_code = nullif(p_datos->>'authorization_code', ''),
        payment_type_code = nullif(p_datos->>'payment_type_code', ''),
        installments_number = v_installments,
        card_last4 = nullif(p_datos->>'card_last4', ''),
        response_code = v_response_code,
        vci = nullif(p_datos->>'vci', ''),
        transaction_date = v_tx_date,
        updated_at = now()
    where id = v_pago.id;

    insert into public.inscripciones (actividad_id, user_id, pago_id)
    values (v_pago.actividad_id, v_pago.user_id, v_pago.id)
    on conflict (actividad_id, user_id) do update
        set pago_id = coalesce(public.inscripciones.pago_id, excluded.pago_id);

    return pg_catalog.jsonb_build_object(
        'status', 'confirmada',
        'pago_id', v_pago.id,
        'actividad_id', v_pago.actividad_id,
        'user_id', v_pago.user_id,
        'buy_order', v_pago.buy_order,
        'monto', v_pago.monto,
        'actividad', v_nombre,
        'cupos_disponibles', v_cupos_disponibles
    );
end;
$$;

create or replace function public.liberar_pago_fallido(
    p_identificador text,
    p_estado text,
    p_datos jsonb default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_actividad_id uuid;
    v_pago record;
    v_response_code integer := case
        when (p_datos->>'response_code') ~ '^-?[0-9]+$' then (p_datos->>'response_code')::integer
        else null
    end;
begin
    if p_estado is null or p_estado not in ('rechazado', 'anulado_usuario', 'expirado', 'error_inicio') then
        return pg_catalog.jsonb_build_object('status', 'estado_no_valido');
    end if;

    if p_identificador is null or length(p_identificador) = 0 or length(p_identificador) > 128 then
        return pg_catalog.jsonb_build_object('status', 'pago_no_encontrado');
    end if;

    select p.actividad_id
    into v_actividad_id
    from public.pagos_inscripcion p
    where p.id::text = p_identificador
       or p.token_ws = p_identificador
    limit 1;

    if not found then
        return pg_catalog.jsonb_build_object('status', 'pago_no_encontrado');
    end if;

    perform 1
    from public.actividades a
    where a.id = v_actividad_id
    for update;

    select *
    into v_pago
    from public.pagos_inscripcion p
    where p.actividad_id = v_actividad_id
      and (p.id::text = p_identificador or p.token_ws = p_identificador)
    limit 1
    for update;

    if v_pago.estado in ('autorizado', 'reembolsado', 'reembolso_en_curso', 'requiere_reembolso_manual') then
        return pg_catalog.jsonb_build_object(
            'status', 'ya_confirmada',
            'actividad_id', v_pago.actividad_id,
            'buy_order', v_pago.buy_order
        );
    end if;

    if not v_pago.cupo_reservado then
        if v_pago.estado = 'confirmando' then
            update public.pagos_inscripcion
            set estado = p_estado,
                response_code = coalesce(v_response_code, response_code),
                vci = coalesce(nullif(p_datos->>'vci', ''), vci),
                payment_type_code = coalesce(nullif(p_datos->>'payment_type_code', ''), payment_type_code),
                card_last4 = coalesce(nullif(p_datos->>'card_last4', ''), card_last4),
                updated_at = now()
            where id = v_pago.id;
        end if;
        return pg_catalog.jsonb_build_object(
            'status', 'ya_liberado',
            'actividad_id', v_pago.actividad_id,
            'buy_order', v_pago.buy_order,
            'estado', v_pago.estado
        );
    end if;

    update public.pagos_inscripcion
    set estado = p_estado,
        cupo_reservado = false,
        response_code = coalesce(v_response_code, response_code),
        vci = coalesce(nullif(p_datos->>'vci', ''), vci),
        payment_type_code = coalesce(nullif(p_datos->>'payment_type_code', ''), payment_type_code),
        card_last4 = coalesce(nullif(p_datos->>'card_last4', ''), card_last4),
        updated_at = now()
    where id = v_pago.id;

    perform pg_catalog.set_config('muni.omitir_notificacion_cupo', 'true', true);
    perform pg_catalog.set_config('muni.no_notificar_user_id', v_pago.user_id::text, true);
    update public.actividades
    set cupos_ocupados = greatest(0, cupos_ocupados - 1)
    where id = v_actividad_id;

    return pg_catalog.jsonb_build_object(
        'status', 'liberado',
        'actividad_id', v_pago.actividad_id,
        'buy_order', v_pago.buy_order,
        'estado', p_estado
    );
end;
$$;

drop function if exists public.listar_pagos_expirados(integer);
create or replace function public.listar_pagos_expirados(p_limite integer default 50)
returns table (
    id uuid,
    actividad_id uuid,
    user_id uuid,
    buy_order text,
    session_id text,
    token_ws text,
    monto integer,
    estado text
)
language sql
security definer
set search_path = ''
as $$
    select p.id, p.actividad_id, p.user_id, p.buy_order, p.session_id, p.token_ws, p.monto, p.estado
    from public.pagos_inscripcion p
    where p.cupo_reservado = true
      and p.estado in ('iniciado', 'pendiente')
      and p.expira_at <= now()
    order by p.expira_at asc
    limit greatest(1, least(coalesce(p_limite, 50), 200));
$$;

-- Cancelación de inscripción gratuita (si tiene pago asociado, exige el flujo con reembolso).
create or replace function public.cancelar_inscripcion_actividad(p_actividad_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_user_id uuid := auth.uid();
    v_nombre text;
    v_cupos_disponibles integer;
    v_pago_id uuid;
begin
    if v_user_id is null then
        return pg_catalog.jsonb_build_object('status', 'no_autenticado');
    end if;

    select a.nombre
    into v_nombre
    from public.actividades a
    where a.id = p_actividad_id
    for update;

    if not found then
        return pg_catalog.jsonb_build_object('status', 'actividad_no_encontrada');
    end if;

    select i.pago_id
    into v_pago_id
    from public.inscripciones i
    where i.actividad_id = p_actividad_id
      and i.user_id = v_user_id
    for update;

    if not found then
        return pg_catalog.jsonb_build_object('status', 'no_inscrito');
    end if;

    if v_pago_id is not null then
        return pg_catalog.jsonb_build_object('status', 'requiere_reembolso', 'pago_id', v_pago_id);
    end if;

    delete from public.inscripciones i
    where i.actividad_id = p_actividad_id
      and i.user_id = v_user_id;

    update public.actividades a
    set cupos_ocupados = greatest(0, a.cupos_ocupados - 1)
    where a.id = p_actividad_id
    returning a.nombre, a.cupos_totales - a.cupos_ocupados
    into v_nombre, v_cupos_disponibles;

    return pg_catalog.jsonb_build_object(
        'status', 'cancelada',
        'actividad', v_nombre,
        'cupos_disponibles', v_cupos_disponibles
    );
end;
$$;

-- Reclamo atómico de reembolso con política de 48 horas antes del evento.
create or replace function public.reclamar_reembolso_inscripcion(
    p_actividad_id uuid,
    p_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_fecha timestamptz;
    v_pago_id uuid;
    v_pago record;
begin
    if p_actividad_id is null or p_user_id is null then
        return pg_catalog.jsonb_build_object('status', 'solicitud_no_valida');
    end if;

    select a.fecha
    into v_fecha
    from public.actividades a
    where a.id = p_actividad_id
    for update;

    if not found then
        return pg_catalog.jsonb_build_object('status', 'actividad_no_encontrada');
    end if;

    select i.pago_id
    into v_pago_id
    from public.inscripciones i
    where i.actividad_id = p_actividad_id
      and i.user_id = p_user_id
    for update;

    if not found then
        return pg_catalog.jsonb_build_object('status', 'no_inscrito');
    end if;

    if v_pago_id is null then
        return pg_catalog.jsonb_build_object('status', 'gratuita');
    end if;

    select *
    into v_pago
    from public.pagos_inscripcion p
    where p.id = v_pago_id
      and p.user_id = p_user_id
    for update;

    if not found then
        return pg_catalog.jsonb_build_object('status', 'pago_no_reembolsable');
    end if;

    if v_pago.estado = 'reembolso_en_curso' then
        return pg_catalog.jsonb_build_object('status', 'reembolso_en_curso');
    end if;

    if v_pago.estado <> 'autorizado' or v_pago.token_ws is null then
        return pg_catalog.jsonb_build_object('status', 'pago_no_reembolsable');
    end if;

    if v_fecha < now() + interval '48 hours' then
        return pg_catalog.jsonb_build_object(
            'status', 'fuera_de_plazo_reembolso',
            'fecha_actividad', v_fecha
        );
    end if;

    update public.pagos_inscripcion
    set estado = 'reembolso_en_curso',
        updated_at = now()
    where id = v_pago.id;

    return pg_catalog.jsonb_build_object(
        'status', 'reclamado',
        'pago_id', v_pago.id,
        'token_ws', v_pago.token_ws,
        'monto', v_pago.monto,
        'buy_order', v_pago.buy_order
    );
end;
$$;

create or replace function public.revertir_reclamo_reembolso(
    p_pago_id uuid,
    p_user_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
    update public.pagos_inscripcion
    set estado = 'autorizado',
        updated_at = now()
    where id = p_pago_id
      and user_id = p_user_id
      and estado = 'reembolso_en_curso';
end;
$$;

create or replace function public.registrar_reembolso_pago(
    p_pago_id uuid,
    p_reembolso_tipo text default null,
    p_reembolso_codigo text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
    update public.pagos_inscripcion
    set estado = 'reembolsado',
        cupo_reservado = false,
        reembolsado_at = now(),
        reembolso_tipo = nullif(p_reembolso_tipo, ''),
        reembolso_codigo = nullif(p_reembolso_codigo, ''),
        updated_at = now()
    where id = p_pago_id
      and estado in ('requiere_reembolso_manual', 'confirmando', 'reembolso_en_curso');

    if not found then
        return pg_catalog.jsonb_build_object('status', 'no_actualizado');
    end if;

    return pg_catalog.jsonb_build_object('status', 'reembolsado');
end;
$$;

create or replace function public.cancelar_inscripcion_con_reembolso(
    p_actividad_id uuid,
    p_user_id uuid,
    p_pago_id uuid,
    p_reembolso_tipo text default null,
    p_reembolso_codigo text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_nombre text;
    v_cupos_disponibles integer;
begin
    select a.nombre
    into v_nombre
    from public.actividades a
    where a.id = p_actividad_id
    for update;

    if not found then
        return pg_catalog.jsonb_build_object('status', 'actividad_no_encontrada');
    end if;

    perform pg_catalog.set_config('muni.no_notificar_user_id', p_user_id::text, true);

    delete from public.inscripciones i
    where i.actividad_id = p_actividad_id
      and i.user_id = p_user_id
      and i.pago_id = p_pago_id;

    if not found then
        return pg_catalog.jsonb_build_object('status', 'no_inscrito');
    end if;

    update public.pagos_inscripcion
    set estado = 'reembolsado',
        reembolsado_at = now(),
        reembolso_tipo = nullif(p_reembolso_tipo, ''),
        reembolso_codigo = nullif(p_reembolso_codigo, ''),
        updated_at = now()
    where id = p_pago_id
      and user_id = p_user_id
      and estado in ('autorizado', 'reembolso_en_curso');

    update public.actividades a
    set cupos_ocupados = greatest(0, a.cupos_ocupados - 1)
    where a.id = p_actividad_id
    returning a.nombre, a.cupos_totales - a.cupos_ocupados
    into v_nombre, v_cupos_disponibles;

    return pg_catalog.jsonb_build_object(
        'status', 'cancelada_reembolsada',
        'actividad', v_nombre,
        'cupos_disponibles', v_cupos_disponibles
    );
end;
$$;

revoke all on function public.inscribir_en_actividad(uuid) from public, anon;
revoke all on function public.cancelar_inscripcion_actividad(uuid) from public, anon;
revoke all on function public.iniciar_pago_inscripcion(uuid, uuid, text, text, integer) from public, anon, authenticated;
revoke all on function public.registrar_token_webpay(uuid, text) from public, anon, authenticated;
revoke all on function public.reclamar_confirmacion_pago(text) from public, anon, authenticated;
revoke all on function public.confirmar_pago_inscripcion(text, jsonb) from public, anon, authenticated;
revoke all on function public.liberar_pago_fallido(text, text, jsonb) from public, anon, authenticated;
revoke all on function public.listar_pagos_expirados(integer) from public, anon, authenticated;
revoke all on function public.reclamar_reembolso_inscripcion(uuid, uuid) from public, anon, authenticated;
revoke all on function public.revertir_reclamo_reembolso(uuid, uuid) from public, anon, authenticated;
revoke all on function public.registrar_reembolso_pago(uuid, text, text) from public, anon, authenticated;
revoke all on function public.cancelar_inscripcion_con_reembolso(uuid, uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.notificar_favoritos_cupo_liberado() from public, anon, authenticated;

grant execute on function public.inscribir_en_actividad(uuid) to authenticated;
grant execute on function public.cancelar_inscripcion_actividad(uuid) to authenticated;
grant execute on function public.iniciar_pago_inscripcion(uuid, uuid, text, text, integer) to service_role;
grant execute on function public.registrar_token_webpay(uuid, text) to service_role;
grant execute on function public.reclamar_confirmacion_pago(text) to service_role;
grant execute on function public.confirmar_pago_inscripcion(text, jsonb) to service_role;
grant execute on function public.liberar_pago_fallido(text, text, jsonb) to service_role;
grant execute on function public.listar_pagos_expirados(integer) to service_role;
grant execute on function public.reclamar_reembolso_inscripcion(uuid, uuid) to service_role;
grant execute on function public.revertir_reclamo_reembolso(uuid, uuid) to service_role;
grant execute on function public.registrar_reembolso_pago(uuid, text, text) to service_role;
grant execute on function public.cancelar_inscripcion_con_reembolso(uuid, uuid, uuid, text, text) to service_role;

-- ============================================================================
-- 3. SEGURIDAD DE PUBLIC.VECINOS Y VERIFICACIÓN DE DISPONIBILIDAD
-- ============================================================================

alter table public.vecinos
    alter column correo_verificado set default false;

drop policy if exists "Vecinos registran su propio perfil" on public.vecinos;

revoke insert, update, delete on table public.vecinos from anon, authenticated;
grant select on table public.vecinos to authenticated;
grant update (primer_nombre, apellido_paterno, apellido_materno, telefono) on table public.vecinos to authenticated;

create or replace function public.sincronizar_perfil_vecino()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
    v_meta jsonb := coalesce(new.raw_user_meta_data, '{}'::jsonb);
    v_rut text := upper(btrim(coalesce(v_meta ->> 'rut', '')));
    v_primer_nombre text := btrim(coalesce(v_meta ->> 'primer_nombre', ''));
    v_apellido_paterno text := btrim(coalesce(v_meta ->> 'apellido_paterno', ''));
    v_apellido_materno text := btrim(coalesce(v_meta ->> 'apellido_materno', ''));
    v_telefono text := btrim(coalesce(v_meta ->> 'telefono', ''));
    v_correo text := lower(btrim(coalesce(new.email, '')));
    v_verificado boolean := (new.email_confirmed_at is not null);
begin
    if v_rut <> ''
       and v_primer_nombre <> ''
       and v_apellido_paterno <> ''
       and v_apellido_materno <> ''
       and v_telefono ~ '^9[0-9]{8}$'
       and v_correo <> '' then
        insert into public.vecinos (
            user_id,
            rut,
            primer_nombre,
            apellido_paterno,
            apellido_materno,
            telefono,
            correo,
            correo_verificado,
            rol
        )
        values (
            new.id,
            v_rut,
            v_primer_nombre,
            v_apellido_paterno,
            v_apellido_materno,
            v_telefono,
            v_correo,
            v_verificado,
            'vecino'
        )
        on conflict (user_id) do update
        set rut = excluded.rut,
            primer_nombre = excluded.primer_nombre,
            apellido_paterno = excluded.apellido_paterno,
            apellido_materno = excluded.apellido_materno,
            telefono = excluded.telefono,
            correo = excluded.correo,
            correo_verificado = public.vecinos.correo_verificado or excluded.correo_verificado,
            updated_at = now();
    end if;

    return new;
end;
$$;

revoke all on function public.verificar_disponibilidad_vecino(text, text) from public, anon, authenticated;
grant execute on function public.verificar_disponibilidad_vecino(text, text) to service_role;

-- ============================================================================
-- 4. TABLA PERSISTENTE DE SESIONES HTTP PARA EXPRESS-SESSION
-- ============================================================================

create table if not exists public.app_sessions (
    sid text primary key,
    sess jsonb not null,
    expire timestamptz not null
);

create index if not exists app_sessions_expire_idx
    on public.app_sessions (expire);

alter table public.app_sessions enable row level security;
revoke all on table public.app_sessions from public, anon, authenticated;
grant select, insert, update, delete on table public.app_sessions to service_role;
