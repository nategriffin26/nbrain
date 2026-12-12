import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Agent } from "../mcp/types.js";
import { freshDatabase } from "../testdb.js";
import { resolveCitations, type Resolution } from "./citations.js";

const life: Agent = { name: "reader", signer: "reader", scopes: ["life"] };
const work: Agent = { ...life, scopes: ["work"] };
const now = new Date("2026-03-08T16:00:00Z");

describe.runIf(!!process.env.TEST_DATABASE_URL)("citation resolution", () => {
  let db: Pool;
  const open = (ids: string[], agent = life) => resolveCitations(db, agent, ids.map(id => ({ id })), now);
  beforeAll(async () => {
    db = (await freshDatabase("citations")).pool;
    await db.query(`
      INSERT INTO memory.items (id,source,kind,at,body,hash,origin,agent,thread,ext_id)
      SELECT id,source,'message','2026-03-01'::date + day,'text',id,'event',agent,thread,id FROM (VALUES
        ('first','gmail',1,null,null), ('second','gmail',2,null,null), ('third','gmail',3,null,null),
        ('retracted','gmail',1,null,null), ('parallel','gmail',2,null,null), ('revised','imessage',4,null,null),
        ('same','gmail',1,null,null), ('tied','gmail',1,null,null), ('cycle','gmail',2,null,null),
        ('lone','gmail',1,null,null), ('before','gmail',1,null,null), ('after','gmail',3,null,null),
        ('secret','gmail',2,null,'hidden'), ('rec:sealed','record',1,null,null), ('sealed','gmail',1,null,null),
        ('other','chat',1,'other','public'), ('own','chat',1,'reader','public'), ('public','saved',1,null,null),
        ('ownprivate','chat',1,'reader','private'), ('part','omp',1,null,'work'), ('work:turn','omp',1,null,'work')
      ) d(id,source,day,agent,thread);
      INSERT INTO memory.chunks(item_id,part,start_at,end_at,heading,people,context,text,embed_hash,embedding)
      VALUES ('first',0,0,4,'','','','text','chunk',array_fill(1::real,ARRAY[1024])::halfvec);
      INSERT INTO memory.records (id,item_id,type,at,start_at,superseded_by,extractor)
      SELECT 'rec:'||id,id,'appointment',at,'2026-04-01',n,'test' FROM memory.items
      JOIN (VALUES ('first','rec:second'),('second','rec:third'),('third',null),('retracted','correction:23'),
        ('parallel',null),('revised','rec:first'), ('same','rec:tied'),('tied',null), ('cycle','rec:cycle'),
        ('lone',null),('before','rec:secret'),('secret','rec:after'),('after',null),('sealed',null),('own','rec:other'),('other',null)
      ) f(key,n) ON key=id;
      INSERT INTO memory.records (id,item_id,type,at,extractor) VALUES ('another','parallel','order','2026-03-01','test');
      UPDATE memory.items SET meta='{"sources":[{"item":"sealed"},{"item":"secret"}]}' WHERE id='rec:sealed';
      INSERT INTO memory.extracted(item_id,hash,state) VALUES ('revised','earlier','read');
      INSERT INTO memory.private(target,by) VALUES ('thread:gmail:hidden','test'),('session:dr:private','test'),
        ('session:ancestor','test'),('work:turn','test'),('calendar:move@6','test');
      INSERT INTO memory.items(id,source,kind,ext_id,at,body,hash,origin,meta)
      SELECT 'calendar:'||slot,'calendar','event',slot,start::timestamptz,'',slot,'event',
        jsonb_build_object('end',finish,'deleted',removed,'recurring',repeats,'all_day',whole)
      FROM (VALUES
        ('move@1','2026-03-09','2026-03-10',true,false,false), ('move@2','2026-03-11','2026-03-12',false,false,false),
        ('move@6','2026-03-14','2026-03-15',false,false,false), ('cancel@3','2026-03-11','2026-03-12',true,false,false),
        ('repeat@4','2026-03-11','2026-03-12',true,true,false), ('repeat@5','2026-03-12','2026-03-13',false,true,false),
        ('dupe@7','2026-03-11','2026-03-12',false,false,false), ('dupe@8','2026-03-12','2026-03-13',false,false,false),
        ('past@9','2026-03-08T15:00:00Z','2026-03-08T16:00:00Z',false,false,false),
        ('holiday@10','2026-03-08T06:00:00Z','2026-03-08T06:00:00Z',false,false,true)
      ) d(slot,start,finish,removed,repeats,whole);
      INSERT INTO memory.sessions(id,root_id,ancestor_ids,harness,original_path,archive_path,source_fingerprint,source_bytes,scope,prompt_count,part_count)
      SELECT id,id,ancestors,'omp',id,id,'hash',1,scope,1,1 FROM (VALUES ('work','{}'::text[],'work'),
        ('child',ARRAY['ancestor'],'work'), ('personal','{}','life')) d(id,ancestors,scope);
      INSERT INTO memory.session_parts(session_id,entry,ordinal,role,kind,scope,text)
      VALUES ('work','turn',1,'user','prompt','work','private'),('work','reply',2,'assistant','answer','work','private'),
        ('work','next',3,'user','prompt','work','public'),('work','tool',4,'tool','tool_result','life','sensitive'),
        ('child','sub',1,'user','brief','work','private'),('personal','direct',1,'user','prompt','life','sensitive');`);
  });
  afterAll(async () => { await db?.end(); });

  it("resolves a quote or record through every notice without turning a message date into an appointment", async () => {
    const [quote, record, latest, missing] = await open(["first#0", "rec:first", "third", "first#1"]);
    expect(quote).toMatchObject({ state: "superseded", cited: { id: "first#0", recordId: "rec:first" }, revisions: [{ id: "second" }, { id: "third" }] });
    expect(record).toMatchObject({ state: "superseded", cited: { id: "first" } });
    if (latest?.state !== "evidence") throw new Error("A message is historical evidence only");
    expect(latest.cited.reportedAt).not.toBe(latest.cited.startsAt);
    expect(missing).toEqual({ state: "unavailable" });
  });

  it("distinguishes retractions, ties, ambiguous sources and broken chains without guessing a winner", async () => {
    const results = await open(["retracted", "same", "parallel", "another", "cycle", "revised", "rec:revised"]);
    expect(results.map(r => r.state)).toEqual(["retracted", "conflict", "conflict", "evidence", "conflict", "evidence", "unavailable"]);
    expect(JSON.stringify(results)).not.toContain("correction:23");
  });

  it("does not disclose hidden items, provenance or even that a hidden successor exists", async () => {
    const [original, unlinked, ...hidden] = await open(["before", "lone", "rec:secret", "secret", "rec:sealed", "absent"]);
    expect(original).toMatchObject({ state: "evidence", cited: { id: "before" } });
    expect(Object.keys(original!)).toEqual(Object.keys(unlinked!));
    expect(hidden).toEqual(Array(4).fill({ state: "unavailable" }));
    expect(JSON.stringify(original)).not.toMatch(/secret|after|hidden/);
    const [own, shared, ...outside] = await open(["own", "public", "other", "ownprivate", "first", "rec:first", "rec:other"], work);
    expect(own).toMatchObject({ state: "evidence", cited: { id: "own" } });
    expect(JSON.stringify(own)).not.toContain("other");
    expect(shared?.state).toBe("evidence");
    expect(outside).toEqual(Array(5).fill({ state: "unavailable" }));
  });

  it("keeps a removed slot removed; a visible single-event move is a lead, never another recurrence", async () => {
    const [moved, cancelled, repeated, ambiguous, expired, day] = await open(
      ["move@1", "cancel@3", "repeat@4", "dupe@7", "past@9", "holiday@10"].map(k => `calendar:${k}`));
    expect(moved).toMatchObject({ state: "removed", cited: { reportedAt: null }, revisions: [{ id: "calendar:move@2" }] });
    for (const r of [cancelled, repeated]) {
      expect(r?.state).toBe("removed");
      expect(r).not.toHaveProperty("revisions");
    }
    expect(ambiguous?.state).toBe("conflict");
    expect(expired?.state).toBe("elapsed");
    expect(day).toMatchObject({ state: "scheduled", cited: { endsAt: "2026-03-09T05:00:00.000Z" } });
  });

  it("does not suggest a retracted calendar replacement or misattribute a worker brief", async () => {
    await db.query(`
      INSERT INTO memory.items(id,source,kind,at,body,hash,origin,meta) VALUES
        ('launch','omp','message',now(),'task','worker','event','{"attribution":"brief"}');
      INSERT INTO memory.items(id,source,kind,at,body,hash,origin,ext_id,meta) VALUES
        ('withdrawn','calendar','event','2026-04-01','','a','event','meeting@1','{"recurring":false,"deleted":true}'),
        ('mistake','calendar','event','2026-04-02','','b','event','meeting@2','{"recurring":false}');
      INSERT INTO memory.records(id,item_id,type,at,extractor,superseded_by)
        VALUES ('rec:mistake','mistake','appointment','2026-04-02','test','correction:8');`);
    const [removed, retracted, worker] = await open(["withdrawn", "mistake", "launch"]);
    expect(removed).not.toHaveProperty("revisions");
    expect(retracted?.state).toBe("retracted");
    expect(worker).toMatchObject({ state: "evidence", cited: { kind: "brief" } });
  });

  it("adding an inaccessible revision cannot change any public field or reveal a later visible receipt", async () => {
    const cases = ["item", "thread", "session", "record", "agent"];
    const ids = cases.map(key => `base:${key}`);
    await db.query(`
      INSERT INTO memory.items(id,source,kind,at,body,hash,origin,agent)
      SELECT prefix||key, CASE prefix WHEN 'rec:base:' THEN 'record' ELSE 'gmail' END,
        'message','2026-03-01','mail','original','event','reader'
      FROM unnest($1::text[]) keys(key), unnest(ARRAY['base:','rec:base:']) p(prefix)`, [cases]);
    await db.query(`INSERT INTO memory.records(id,item_id,type,at,extractor)
      SELECT 'rec:'||id,id,'order','2026-03-01','test' FROM unnest($1::text[]) items(id)`, [ids]);
    const before = await open(ids, work);
    expect(before.every(result => result.state === "evidence" && result.cited.recordId)).toBe(true);
    await db.query(`
      INSERT INTO memory.items(id,source,kind,at,body,hash,origin,agent,thread)
      SELECT prefix||key, CASE prefix WHEN 'rec:new:' THEN 'record' ELSE 'gmail' END,
        'message','2026-03-02','later','private','event',CASE WHEN key='agent' AND prefix='new:' THEN 'other' ELSE 'reader' END,key
      FROM unnest($1::text[]) keys(key), unnest(ARRAY['new:','rec:new:']) p(prefix)`, [cases]);
    await db.query(`INSERT INTO memory.items(id,source,kind,at,body,hash,origin,agent) VALUES
      ('tail','gmail','message','2026-03-03','later','tail','event','reader'),
      ('rec:tail','record','record','2026-03-03','later','tail','event','reader');
      INSERT INTO memory.records(id,item_id,type,at,extractor) VALUES ('rec:tail','tail','order','2026-03-03','test')`);
    await db.query(`INSERT INTO memory.records(id,item_id,type,at,extractor,superseded_by)
      SELECT 'rec:new:'||key,'new:'||key,'order','2026-03-02','test','rec:tail' FROM unnest($1::text[]) keys(key)`, [cases]);
    await db.query(`UPDATE memory.records SET superseded_by=replace(id,'rec:base:','rec:new:') WHERE id LIKE 'rec:base:%'`);
    await db.query(`INSERT INTO memory.private(target,by) VALUES ('new:item','test'),('thread:gmail:thread','test'),
      ('session:session','test'),('rec:new:record','test')`);
    expect(await open(ids, work)).toEqual(before);
  });

  it("applies session ancestry, part scope and private prompt spans, even with broader scopes", async () => {
    const ids = ["work#turn", "work#reply", "child#sub", "work#next", "work#tool", "personal#direct"].map(k => `session:${k}`);
    expect((await open(ids, work)).map(r => r.state)).toEqual(["unavailable", "unavailable", "unavailable", "evidence", "unavailable", "unavailable"]);
    expect((await open(ids, life)).map(r => r.state)).toEqual(["unavailable", "unavailable", "unavailable", "evidence", "evidence", "evidence"]);
    expect(await open(ids, { ...life, scopes: ["write"] })).toEqual(Array(ids.length).fill({ state: "unavailable" }));
  });

  it("detects an in-place edit, not an unrelated change or the order of the request", async () => {
    const [before] = await open(["public"]);
    if (before?.state !== "evidence") throw new Error("No receipt");
    await db.query("UPDATE memory.items SET body='edited', hash='new' WHERE id='public'");
    const receipts = [before.cited, { id: "public" }, before.cited];
    expect((await resolveCitations(db, life, receipts, now)).map(r => r.state)).toEqual(["changed", "evidence", "changed"]);
  });

  it("never widens a miss to a neighbouring chunk, a session or a SQL pattern", async () => {
    const suffixes = ["%", "'", "\u0000", "__proto__", "constructor", "0".repeat(100), "1e3", "-1", "#", "_", "\ud800"];
    const ids = ["first#", "session:work#", "rec:secret#"].flatMap(prefix => suffixes.map(s => prefix + s));
    const results: Resolution[] = await open(ids);
    expect(results).toEqual(ids.map(() => ({ state: "unavailable" })));
  });
});
