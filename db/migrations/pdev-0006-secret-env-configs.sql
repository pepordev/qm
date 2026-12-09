-- Secret env mappings per scope (credentials patch). Replaces pdev-0005, which moved project env out of
-- projects and can no longer run once 0037 makes projects read-only. Idempotent: on databases that ran
-- pdev-0005 the table exists, and its project rows are re-keyed to the bot each project became.
CREATE TABLE IF NOT EXISTS public.secret_env_configs (
    id text NOT NULL,
    json jsonb NOT NULL,
    tenant_id uuid DEFAULT public.qm_bound_tenant() NOT NULL,
    CONSTRAINT secret_env_configs_pkey PRIMARY KEY (tenant_id, id),
    CONSTRAINT secret_env_configs_tenant FOREIGN KEY (tenant_id) REFERENCES public.tenants(id)
);

ALTER TABLE public.secret_env_configs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON public.secret_env_configs;
CREATE POLICY tenant_isolation ON public.secret_env_configs USING ((tenant_id = public.qm_bound_tenant())) WITH CHECK ((tenant_id = public.qm_bound_tenant()));

CREATE OR REPLACE FUNCTION public.claim_secret_env_configs() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT tenant_id, id FROM secret_env_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) ORDER BY tenant_id, id $$;

CREATE OR REPLACE FUNCTION public.claim_secret_env_configs_tenants() RETURNS TABLE(tenant_id uuid, id text)
    LANGUAGE sql SECURITY DEFINER
    SET search_path TO 'public', 'pg_temp'
    AS $$ SELECT DISTINCT tenant_id, 'secret_env_configs'::text FROM secret_env_configs WHERE true AND tenant_id IN (SELECT qm_serving_tenants()) $$;

INSERT INTO public.secret_env_configs (tenant_id, id, json)
SELECT s.tenant_id, 'persona:' || m.bot_id, jsonb_set(s.json, '{scopeId}', to_jsonb('persona:' || m.bot_id))
FROM public.secret_env_configs s
JOIN public.project_bot_map m
  ON m.tenant_id = s.tenant_id AND s.id = 'group:web-project-' || m.project_id AND m.bot_id IS NOT NULL
ON CONFLICT (tenant_id, id) DO NOTHING;

DELETE FROM public.secret_env_configs s
USING public.project_bot_map m
WHERE m.tenant_id = s.tenant_id AND s.id = 'group:web-project-' || m.project_id;

INSERT INTO public.durable_map_versions(tenant_id, tbl, v)
SELECT DISTINCT tenant_id, 'secret_env_configs', 1 FROM public.project_bot_map
ON CONFLICT (tenant_id, tbl) DO UPDATE SET v = public.durable_map_versions.v + 1;
