-- Shared side tables for all three candidates. Each fixture has one instance.
CREATE TABLE observed (env integer, resource text, facts jsonb NOT NULL, PRIMARY KEY(env,resource)) PARTITION BY LIST(env);
DO $$ BEGIN FOR i IN 1..4 LOOP EXECUTE format('CREATE TABLE observed_%s PARTITION OF observed FOR VALUES IN (%s)',i,i); END LOOP; END $$;
INSERT INTO observed SELECT (body->>'environment')::integer,body->>'resource',body->'facts'
FROM at_validity(16) WHERE kind='inventory';
INSERT INTO observed VALUES(1,'new-subnet','{"prefix":"10.251.2.0/24"}');

CREATE TABLE change_set (cs integer PRIMARY KEY, revision integer NOT NULL);
CREATE TABLE revision (cs integer REFERENCES change_set, rev integer, base_v integer REFERENCES version,
    PRIMARY KEY(cs,rev));
CREATE TABLE operation (cs integer, rev integer, seq integer, author text NOT NULL,
    kind text, id integer, verb text, args jsonb, PRIMARY KEY(cs,rev,seq), FOREIGN KEY(cs,rev) REFERENCES revision);
CREATE TABLE pin (cs integer, rev integer, env integer, resource text, facts jsonb,
    PRIMARY KEY(cs,rev,env,resource), FOREIGN KEY(cs,rev) REFERENCES revision);
CREATE TABLE preview (cs integer, rev integer, zone integer, display jsonb, content jsonb,
    PRIMARY KEY(cs,rev,zone), FOREIGN KEY(cs,rev) REFERENCES revision);
CREATE TABLE approval (cs integer, seen_rev integer, zone integer, approver text, PRIMARY KEY(cs,zone,approver),
    FOREIGN KEY(cs,seen_rev,zone) REFERENCES preview);
INSERT INTO change_set VALUES(1,2);
INSERT INTO revision VALUES(1,1,14),(1,2,16);
INSERT INTO operation VALUES
    (1,1,1,'author-a','rule',651,'edit','{"port":80}'),
    (1,1,2,'author-b','position',800,'move','{"above":801,"below":802,"folder":9}'),
    (1,1,3,'author-a','zone',1,'bind','{"resource":"new-subnet"}');
INSERT INTO pin VALUES(1,1,1,'new-subnet','{"prefix":"10.251.1.0/24"}');
INSERT INTO pin SELECT 1,2,env,resource,facts FROM observed WHERE resource='new-subnet';
-- Exact rendered diff and its normalized, ordered traffic content are immutable
-- per revision/Zone. Keep prior artifacts reachable by an Approval.
INSERT INTO preview
SELECT 1,rev,zone,jsonb_build_object('name','allow-'||rev,'priority',100+rev,'port',port),
    jsonb_build_array(jsonb_build_object('action','allow','port',port,'direction','inbound'))
FROM (VALUES(1,1,443),(2,1,80),(1,2,443),(2,2,443)) x(rev,zone,port);
INSERT INTO approval VALUES(1,1,1,'reviewer-a'),(1,1,2,'reviewer-b');

CREATE VIEW approval_check AS
SELECT a.zone, prior.display AS approved, latest.display AS current,
    prior.content IS DISTINCT FROM latest.content AS reset
FROM approval a JOIN change_set c USING(cs)
JOIN preview prior ON (prior.cs,prior.rev,prior.zone)=(a.cs,a.seen_rev,a.zone)
JOIN preview latest ON (latest.cs,latest.rev,latest.zone)=(a.cs,c.revision,a.zone);

-- The Version links to its committed Change set. Materialize the fixture's
-- author edits for V15 so Revert can read only the keys that Commit touched.
INSERT INTO change_set VALUES (15,1);
INSERT INTO revision VALUES (15,1,14);
INSERT INTO operation
SELECT 15,1,row_number() OVER (ORDER BY kind,id),'author-c',kind,id,'edit',body
FROM delta WHERE v=15 AND kind IN ('rule','object','zone');
CREATE TABLE commit_source (v integer PRIMARY KEY REFERENCES version, cs integer, rev integer,
    FOREIGN KEY(cs,rev) REFERENCES revision);
INSERT INTO commit_source VALUES (15,15,1);
