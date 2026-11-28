-- Throwaway fixture. A key identifies one entity or generated rule across Versions.
CREATE TABLE version (v integer PRIMARY KEY, engine text NOT NULL);
INSERT INTO version SELECT v, CASE WHEN v < 12 THEN '1.0' ELSE '1.1' END FROM generate_series(1,16) v;
CREATE TEMP TABLE seed (kind text, id integer, body jsonb);
INSERT INTO seed
SELECT 'rule', i, jsonb_build_object('name','rule-'||i,'action','allow','source',i,
    'destination',i,'protocol','tcp','port',443,'owner',md5(i::text)) FROM generate_series(1,10000) i
UNION ALL SELECT 'position', i, jsonb_build_object('rank',1024*i,'folder',1+(i-1)/100) FROM generate_series(1,10000) i
UNION ALL SELECT 'folder', i, jsonb_build_object('name','group-'||i,'rank',(i-1)*102400) FROM generate_series(1,100) i
UNION ALL SELECT 'zone', i, jsonb_build_object('name','zone-'||i,'subnet',i,'egress','closed','extra','[]'::jsonb) FROM generate_series(1,20000) i
UNION ALL SELECT 'object', i, jsonb_build_object('name','object-'||i,'type',case when i<=500 then 'ASG' else 'Address' end,
    'vnet',1+(i-1)/100) FROM generate_series(1,10000) i
UNION ALL SELECT 'nsg', i, jsonb_build_object('zone',1+(i-1)/4,'rule',1+(i-1)%10000,
    'name','allow-'||i,'priority',100+(i-1)%4,'action','allow','port',443,'protocol','tcp','direction','inbound')
    FROM generate_series(1,80000) i
UNION ALL SELECT 'managed_asg', i, jsonb_build_object('object',1+(i-1)/2,'vnet',1+(i-1)%2,'name','managed-'||i) FROM generate_series(1,1000) i
UNION ALL SELECT 'member', i, jsonb_build_object('asg',1+(i-1)%1000,'nic',i,'ipConfig','primary') FROM generate_series(1,10000) i
UNION ALL SELECT 'settings', 1, '{"internal":["10.0.0.0/8"],"settleSeconds":30}'::jsonb;
-- Each resource has a stable logical key, including its Environment.
INSERT INTO seed
SELECT 'inventory', row_number() over(order by resource,i)::integer,
    jsonb_build_object('type',resource,'environment',1+(i-1)%4,'resource',resource||'-'||i,
      'facts',case resource when 'subnet' then jsonb_build_object('prefix', host('10.0.0.0'::inet + 256*(i-1))||'/24','privateEndpointNetworkPolicies','Enabled')
      when 'vnet' then '{"addressSpace":["10.0.0.0/8"]}'::jsonb
      when 'peering' then jsonb_build_object('remoteVnet',1+i%200)
      when 'externalMember' then jsonb_build_object('nic',i,'externalAsg',1+i%200)
      when 'subscription' then jsonb_build_object('environment',i)
      else jsonb_build_object('ip',('10.0.0.1'::inet+i)::text) end)
FROM (VALUES ('subnet',20000),('nic',20000),('vnet',200),('peering',400),
    ('privateEndpoint',1000),('externalMember',2000),('subscription',4)) t(resource,n)
CROSS JOIN LATERAL generate_series(1,n) i;

-- The journal stores after-images. NULL is a deletion; an absent edit inherits its predecessor.
CREATE TABLE delta (kind text, id integer, v integer REFERENCES version, body jsonb, PRIMARY KEY(kind,id,v));
INSERT INTO delta SELECT kind,id,1,body FROM seed;
-- Change 50 Rules and the 400 generated entries that reference them each Version.
INSERT INTO delta
SELECT kind,id,v,body || jsonb_build_object('port',443+v) FROM seed CROSS JOIN (SELECT v FROM generate_series(2,16) v WHERE v<>12) versions
WHERE (kind='rule' AND id BETWEEN 50*(v-2)+1 AND 50*(v-1))
   OR (kind='nsg' AND (body->>'rule')::integer BETWEEN 50*(v-2)+1 AND 50*(v-1));
INSERT INTO delta
SELECT kind,id,v,body || CASE kind
    WHEN 'settings' THEN '{"internal":["10.0.0.0/8","172.16.0.0/12"]}'::jsonb
    WHEN 'folder' THEN jsonb_build_object('name','renamed-'||id)
    WHEN 'member' THEN jsonb_build_object('ipConfig','secondary-'||v)
    WHEN 'inventory' THEN jsonb_build_object('facts',jsonb_build_object('nic',id+v,'externalAsg',1+id%200))
    ELSE jsonb_build_object('name',kind||'-'||id||'-'||v) END FROM seed CROSS JOIN (SELECT v FROM generate_series(2,16) v WHERE v<>12) versions
WHERE (kind='inventory' AND id BETWEEN 100*v AND 100*v+99)
   OR (kind IN ('object','zone','member') AND id BETWEEN v AND v+4)
   OR (kind='settings' AND v=7)
   OR (kind='folder' AND id=2 AND v=5);
-- Remove a membership, leave a gap and add it again. Re-translation at V12
-- also changes generated names estate-wide without changing those Rules.
INSERT INTO delta VALUES ('member',9999,6,NULL);
INSERT INTO delta SELECT kind,id,10,body FROM seed WHERE kind='member' AND id=9999;
INSERT INTO delta
SELECT DISTINCT ON (kind,id) kind,id,12,body || jsonb_build_object('name','generated-'||id)
FROM delta WHERE kind='nsg' AND v<=12 ORDER BY kind,id,v DESC
ON CONFLICT (kind,id,v) DO UPDATE SET body=excluded.body;
UPDATE delta SET body=body||jsonb_build_object('name','generated-'||id) WHERE kind='nsg' AND v>12;
CREATE INDEX delta_version ON delta(v);

CREATE TABLE validity (kind text, id integer, first_v integer, until_v integer, body jsonb NOT NULL,
    PRIMARY KEY(kind,id,first_v), CHECK(first_v < until_v));
INSERT INTO validity
SELECT * FROM (SELECT kind,id,v,lead(v) OVER(PARTITION BY kind,id ORDER BY v),body FROM delta) spans WHERE body IS NOT NULL;
CREATE UNIQUE INDEX validity_current ON validity(kind,id) WHERE until_v IS NULL;
CREATE TABLE snapshot (v integer,kind text,id integer,body jsonb NOT NULL, PRIMARY KEY(v,kind,id));
INSERT INTO snapshot
SELECT v,kind,id,body FROM version JOIN validity ON first_v<=v AND (until_v>v OR until_v IS NULL)
ORDER BY v,kind,id;

CREATE FUNCTION at_snapshot(n integer) RETURNS TABLE(kind text,id integer,body jsonb)
LANGUAGE sql STABLE AS $$ SELECT kind,id,body FROM snapshot WHERE v=n $$;
CREATE FUNCTION at_delta(n integer) RETURNS TABLE(kind text,id integer,body jsonb)
LANGUAGE sql STABLE AS $$ SELECT * FROM (SELECT DISTINCT ON(kind,id) kind,id,body FROM delta
    WHERE v<=n ORDER BY kind,id,v DESC) latest WHERE body IS NOT NULL $$;
CREATE FUNCTION at_validity(n integer) RETURNS TABLE(kind text,id integer,body jsonb)
LANGUAGE sql STABLE AS $$ SELECT kind,id,body FROM validity WHERE first_v<=n AND (until_v IS NULL OR until_v>n) $$;
