-- SerreCheap – schéma de la base Supabase (projet « ouik-serre-che », ref bjuiovhcxanjivjdcmkt)
-- État au 29/11/2026. Ce fichier sert de référence et de script de reconstruction :
-- il est idempotent (on peut le rejouer sur une base vide).
--
-- Règle de sécurité : toutes les tables ont RLS activé SANS politique.
--   → le rôle « anon » (clé publique de l'appli) ne peut rien lire ni écrire directement ;
--   → seul le relais (Edge Function « search », rôle service) y accède ;
--   → la VM passe uniquement par les 4 fonctions SECURITY DEFINER ci-dessous,
--     protégées par sa clé (OUIKFINDER_KEY), dont seule l'empreinte sha256 est stockée.

create extension if not exists pgcrypto with schema extensions;

-- Réglages et secrets côté serveur ---------------------------------------------------------
-- clés utilisées :
--   fb_key_sha256  empreinte sha256 (hex) de la clé de la VM (OUIKFINDER_KEY dans config.env)
--   vm_seen        dernier passage de la VM (mis à jour à chaque vm_take_job, toutes les ~4 s)
--   vapid_public   clé publique VAPID des notifications (la même est dans web/config.js)
--   vapid_private  clé privée VAPID (ne JAMAIS la mettre dans le dépôt)
--   apify_token    jeton du compte 1. Le compte 2 utilise le secret Edge Function APIFY_TOKEN_2.
--   anon_key       clé publique Supabase, utilisée par la planification pg_cron
--   cron_secret    secret partagé entre pg_cron et la route /search/fb-refresh
--   fb_last        date et résultat de la dernière lecture Facebook
create table if not exists public.app_config (
  key        text primary key,
  value      text not null,
  updated_at timestamptz not null default now()
);
alter table public.app_config enable row level security;

-- Groupes Ouik ajoutés à la main (menu Partager ou « Ajouter un groupe Ouik reçu par message ») --
-- owner  : identifiant anonyme de l'appareil qui l'a ajouté (créé par l'appli, en-tête x-device)
-- public : false = visible seulement par cet appareil ; true = montré à tous les utilisateurs
create table if not exists public.shared_links (
  id         bigint generated always as identity primary key,
  ouik_url   text not null,
  ski_date   date,
  note       text,
  source     text not null default 'partage',
  owner      text,
  public     boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index if not exists shared_links_owner_url on public.shared_links (owner, ouik_url);
alter table public.shared_links enable row level security;

-- File de demandes de lecture Ouikalendar pour la VM ----------------------------------------
-- status : pending (déposée par le relais) → taken (prise par la VM) → done (résultat dans result)
create table if not exists public.vm_jobs (
  id         bigint generated always as identity primary key,
  ski_date   date not null,
  days       int  not null default 1,
  status     text not null default 'pending',
  result     jsonb,
  created_at timestamptz not null default now(),
  taken_at   timestamptz,
  done_at    timestamptz,
  device     text            -- appareil qui a demandé (sa demande en attente est annulée par la suivante)
);
alter table public.vm_jobs add column if not exists device text;
create index if not exists vm_jobs_device_pending on public.vm_jobs (device) where status = 'pending';
alter table public.vm_jobs enable row level security;

-- Groupes surveillés (notifications push) ---------------------------------------------------
-- sub      : abonnement push du navigateur (PushSubscription.toJSON())
-- state    : mémoire de la surveillance {seen, gone, full, members, now, cheaper, eve}
-- active   : passe à false après la date, si l'abonnement push n'existe plus, ou sur « Arrêter »
create table if not exists public.watches (
  id           bigint generated always as identity primary key,
  ski_date     date not null,
  days         int  not null default 1,
  skiers       int  not null default 1,
  holiski_pass boolean not null default false,
  ouik_link    text not null,
  captain      text,
  sub          jsonb not null,
  endpoint     text not null,
  state        jsonb not null default '{}'::jsonb,
  active       boolean not null default true,
  created_at   timestamptz not null default now(),
  unique (endpoint, ouik_link)
);
alter table public.watches enable row level security;

-- Publications du groupe Facebook public lues par la VM ou Apify
create table if not exists public.fb_posts (
  id          text primary key,
  url         text,
  posted_at   timestamptz,
  text        text,
  ouik_links  text[] not null default '{}',
  dates       date[] not null default '{}',
  fetched_at  timestamptz not null default now()
);
alter table public.fb_posts enable row level security;

-- Planification de la lecture Facebook (clés lues dans app_config : anon_key, cron_secret ; apify_token pour le relais)
create extension if not exists pg_cron;
create extension if not exists pg_net;
create or replace function public.fb_refresh_call() returns void language sql security definer set search_path to 'public' as $f$
  select net.http_post(
    url := 'https://bjuiovhcxanjivjdcmkt.supabase.co/functions/v1/search/fb-refresh',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (select value from app_config where key = 'anon_key'),
      'apikey', (select value from app_config where key = 'anon_key')),
    body := jsonb_build_object('key', (select value from app_config where key = 'cron_secret')),
    timeout_milliseconds := 150000);
$f$;
revoke all on function public.fb_refresh_call() from public, anon, authenticated;
-- select cron.schedule('serrecheap-facebook-weekend', '5 6,12,16,17,18,19,20,21 * * 4,5,6', 'select public.fb_refresh_call()');
-- select cron.schedule('serrecheap-facebook-semaine', '5 11,16 * * 0,1,2,3', 'select public.fb_refresh_call()');

-- Groupes vus sur Ouikalendar (mémorisés pour le calendrier du mois, 7 jours)
create table if not exists public.okal_groups (
  ouik_link  text primary key,
  ski_date   date,
  seen_at    timestamptz not null default now()
);
alter table public.okal_groups enable row level security;

-- État des groupes Ouik déjà vérifiés, commun à tous les utilisateurs : un groupe annulé ou passé n'est plus revérifié
create table if not exists public.ouik_orders (
  id          text primary key,                    -- ord_…
  state       jsonb,                               -- type Order du relais ; null = Ouik n'a pas répondu
  checked_at  timestamptz not null default now(),
  dead_since  timestamptz                          -- première lecture « annulé ou passé », null si ouvert
);
alter table public.ouik_orders enable row level security;
revoke all on public.ouik_orders from anon, authenticated;
grant select, insert, update, delete on public.ouik_orders to service_role;

-- Compteur d'utilisation : un appareil = une ligne (empreinte de l'identifiant anonyme de l'appli, jamais l'adresse IP).
-- Prénom seulement si l'utilisateur l'a donné. Effacé 6 mois après la dernière visite, ou tout de suite s'il refuse le comptage.
create table if not exists public.devices (
  id          text primary key,
  platform    text not null,
  name        text,
  first_seen  timestamptz not null default now(),
  last_seen   timestamptz not null default now()
);
create table if not exists public.device_days (
  device_id  text not null references public.devices(id) on delete cascade,
  day        date not null,
  searches   integer not null default 0,
  primary key (device_id, day)
);
alter table public.devices enable row level security;
alter table public.device_days enable row level security;
revoke all on public.devices, public.device_days from anon, authenticated;
grant select, insert, update, delete on public.devices, public.device_days to service_role;

create or replace function public.track_visit(p_id text, p_platform text, p_search boolean, p_name text default null)
returns void language sql security invoker set search_path = public as $$
  insert into devices as d (id, platform, name) values (p_id, p_platform, nullif(p_name, ''))
  on conflict (id) do update set last_seen = now(), platform = excluded.platform,
    name = case when p_name is null then d.name else nullif(p_name, '') end;
  insert into device_days as x (device_id, day, searches)
  values (p_id, (now() at time zone 'Europe/Paris')::date, p_search::int)
  on conflict (device_id, day) do update set searches = x.searches + excluded.searches;
  delete from devices where last_seen < now() - interval '6 months';
$$;
revoke all on function public.track_visit(text, text, boolean, text) from public, anon, authenticated;
grant execute on function public.track_visit(text, text, boolean, text) to service_role;

-- Trace minimale des recherches (date cherchée + heure) : sert à sauter les lectures Facebook inutiles (30 jours)
create table if not exists public.search_log (
  id        bigint generated always as identity primary key,
  ski_date  date not null,
  at        timestamptz not null default now()
);
create index if not exists search_log_at on public.search_log (at);
alter table public.search_log enable row level security;

-- Fonctions appelées par la VM (HTTPS sortant uniquement, clé vérifiée par empreinte) -------
create or replace function public.vm_take_job(p_key text)
returns table(id bigint, ski_date date, days int)
language plpgsql security definer set search_path to 'public', 'extensions' as $$
begin
  if encode(extensions.digest(p_key, 'sha256'), 'hex') is distinct from
     (select value from app_config where key = 'fb_key_sha256') then
    raise exception 'cle invalide';
  end if;
  insert into app_config(key, value, updated_at) values ('vm_seen', now()::text, now())
    on conflict (key) do update set value = excluded.value, updated_at = now();
  delete from vm_jobs where created_at < now() - interval '1 day';
  return query
    update vm_jobs j set status = 'taken', taken_at = now()
    where j.id = (select v.id from vm_jobs v where v.status = 'pending' and v.created_at > now() - interval '2 minutes'
                  order by v.created_at limit 1 for update skip locked)
    returning j.id, j.ski_date, j.days;
end $$;

create or replace function public.vm_finish_job(p_key text, p_id bigint, p_result jsonb)
returns void
language plpgsql security definer set search_path to 'public', 'extensions' as $$
begin
  if encode(extensions.digest(p_key, 'sha256'), 'hex') is distinct from
     (select value from app_config where key = 'fb_key_sha256') then
    raise exception 'cle invalide';
  end if;
  update vm_jobs set status = 'done', result = p_result, done_at = now() where id = p_id;
end $$;

create or replace function public.vm_watch_dates(p_key text)
returns table(ski_date date, days int)
language plpgsql security definer set search_path to 'public', 'extensions' as $$
#variable_conflict use_column  -- les colonnes de sortie portent le même nom que celles de watches
begin
  if encode(extensions.digest(p_key, 'sha256'), 'hex') is distinct from
     (select value from app_config where key = 'fb_key_sha256') then
    raise exception 'cle invalide';
  end if;
  update watches w set active = false where w.active and w.ski_date < (now() at time zone 'Europe/Paris')::date;
  return query select w.ski_date, max(w.days)::int from watches w where w.active group by w.ski_date order by 1;
end $$;

-- signe de vie de la VM (toutes les 20 s, même pendant une lecture)
create or replace function public.vm_ping(p_key text)
returns void
language plpgsql security definer set search_path to 'public', 'extensions' as $$
begin
  if encode(extensions.digest(p_key, 'sha256'), 'hex') is distinct from
     (select value from app_config where key = 'fb_key_sha256') then
    raise exception 'cle invalide';
  end if;
  insert into app_config(key, value, updated_at) values ('vm_seen', now()::text, now())
    on conflict (key) do update set value = excluded.value, updated_at = now();
end $$;

revoke all on function public.vm_take_job(text) from public;
revoke all on function public.vm_ping(text) from public;
grant execute on function public.vm_ping(text) to anon;
revoke all on function public.vm_finish_job(text, bigint, jsonb) from public;
revoke all on function public.vm_watch_dates(text) from public;
grant execute on function public.vm_take_job(text) to anon;
grant execute on function public.vm_finish_job(text, bigint, jsonb) to anon;
grant execute on function public.vm_watch_dates(text) to anon;

-- Initialisation (à faire une fois, valeurs à générer) :
--   insert into app_config(key, value) values
--     ('fb_key_sha256', encode(extensions.digest('<OUIKFINDER_KEY>', 'sha256'), 'hex')),
--     ('vapid_public',  '<clé publique VAPID>'),
--     ('vapid_private', '<clé privée VAPID>');
--   (clés VAPID : npx web-push generate-vapid-keys)

-- ---------- Lecture du groupe Facebook par la VM (v13), en alternance avec Apify ----------
-- Clés app_config utilisées :
--   fb_vm_request   demande de lecture pour la VM ({"at","trigger"}), effacée quand la VM la prend
--   fb_vm_taken     dernière demande prise par la VM (surveillance : demande jamais prise = VM arrêtée)
--   fb_vm_paused    VM en pause jusqu'à cette date (Facebook l'a bloquée ou la page n'est plus lisible)
--   fb_next_source  « vm » ou « apify » : source de la prochaine lecture (alternance)
--   fb_next_apify   compte à essayer en priorité (« 1 » ou « 2 »)
--   apify_out       échéance de la pause du compte 1
--   apify_out_2     échéance de la pause du compte 2
--   fb_running      identifiant du verrou Apify, périmé après 4 min selon updated_at
--   fb_alert        alerte en cours, affichée dans l'appli ({"kind","text","at"})
--   fb_alert_sent_<type> dernier envoi d'une alerte de ce type (au plus une toutes les 12 h)
--   admin_sub       abonnement aux notifications de l'administrateur (alertes de surveillance)
create table if not exists public.fb_reads (
  id        bigserial primary key,
  at        timestamptz not null default now(),
  source    text not null,          -- vm | apify1 | apify2 | aucune | apify (avant v44)
  trigger   text,                   -- slot | search | fallback | essai
  ok        boolean not null,
  seen      int,                    -- publications vues (VM)
  posts     int,                    -- nouvelles publications enregistrées
  links     int,
  error     text
);
alter table public.fb_reads enable row level security;
revoke all on public.fb_reads from anon, authenticated;

create or replace function public.vm_take_fb(p_key text)
returns jsonb
language plpgsql security definer set search_path to 'public', 'extensions' as $$
declare r jsonb;
begin
  if encode(extensions.digest(p_key, 'sha256'), 'hex') is distinct from
     (select value from app_config where key = 'fb_key_sha256') then
    raise exception 'cle invalide';
  end if;
  delete from app_config where key = 'fb_vm_request' and updated_at > now() - interval '15 minutes' returning value::jsonb into r;
  delete from app_config where key = 'fb_vm_request'; -- demande trop ancienne : abandonnée
  if r is null then return null; end if;
  insert into app_config(key, value, updated_at) values ('fb_vm_taken', now()::text, now())
    on conflict (key) do update set value = excluded.value, updated_at = now();
  return r || jsonb_build_object(
    'since', (select max(posted_at) from fb_posts),
    'known', coalesce((select jsonb_agg(m[1]) from fb_posts, regexp_match(url, '/(?:permalink|posts)/(\d+)') m
                       where posted_at > now() - interval '4 days'), '[]'::jsonb));
end $$;
revoke all on function public.vm_take_fb(text) from public;
grant execute on function public.vm_take_fb(text) to anon;
