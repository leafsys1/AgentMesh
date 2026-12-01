import assert from 'node:assert/strict';
import test from 'node:test';

process.env.HUB_HINDSIGHT_URL='https://hindsight-fixture.invalid';
const memory=await import('../packages/knowledge/gateway.js');
const task='19aefaf4-7037-4a3d-860e-54d934f5e891';
const alpha={id:'92e8f0ed-2558-43af-8eb9-fd4f2c54989f',task_id:task,hindsight_layout:'task'};
const beta={id:'34fb2510-5e3d-4e35-8488-4cb8e4301ca3',task_id:task,hindsight_layout:'task'};

test('one task bank, separate source documents and observation scopes',()=>{
  assert.equal(memory.memoryBank(alpha),'hub-v2-task-'+task);
  assert.equal(memory.memoryBank(alpha),memory.memoryBank(beta));
  assert.notEqual(memory.memoryBank(alpha),memory.memoryBank({...beta,task_id:'133cb327-d195-4fe4-9428-845a67ae4527'}));
  assert.notEqual(memory.sourceTag(alpha),memory.sourceTag(beta));
  const {tags,observation_scopes}=memory.memoryDocumentScope(alpha);
  assert.ok(tags.includes(memory.sourceTag(alpha)));
  assert.deepEqual(observation_scopes,[[memory.sourceTag(alpha)]]);
  assert.equal(memory.memoryPath({...alpha,hindsight_layout:'source'}),memory.sourcePath(alpha.id));
  assert.equal(memory.memoryPath({...alpha,hindsight_layout:'task_with_legacy'}),memory.memoryPath(alpha));
});

test('list requests scope facts to the document and observations to the source tag',()=>{
  const params=type=>new URL(memory.listMemoryPath(alpha,{type,limit:20,offset:0}),'http://fixture.invalid').searchParams;
  const facts=params('world'),observations=params('observation');
  assert.equal(facts.get('document_id'),alpha.id);
  assert.equal(observations.has('document_id'),false);
  for(const query of [facts,observations]){
    assert.equal(query.get('tags'),memory.sourceTag(alpha));
    assert.equal(query.get('tags_match'),'all_strict');
  }
  const tags=[memory.sourceTag(alpha)];
  assert.ok(memory.scopedMemoryUnit(alpha,{document_id:alpha.id,fact_type:'world',tags}));
  assert.ok(memory.scopedMemoryUnit(alpha,{document_id:null,fact_type:'observation',tags}));
  assert.ok(!memory.scopedMemoryUnit(alpha,{document_id:beta.id,fact_type:'world',tags}));
  assert.ok(!memory.scopedMemoryUnit(alpha,{document_id:alpha.id,fact_type:'world',tags:[]}));
  assert.ok(!memory.scopedMemoryUnit(alpha,{document_id:null,fact_type:'observation',tags:[memory.sourceTag(beta)]}));
  assert.ok(!memory.scopedMemoryUnit(alpha,{document_id:null,fact_type:'observation',tags:[...tags,memory.sourceTag(beta)]}));
  assert.ok(!memory.scopedMemoryUnit(alpha,{document_id:null,fact_type:'world',tags}));
});

test('recall uses strict tags and refuses a backend hit that belongs to another document',async t=>{
  let results=[{document_id:beta.id,tags:[memory.sourceTag(alpha)]}];
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(new URL(url).pathname,memory.memoryPath(alpha)+'/memories/recall');
    const body=JSON.parse(options.body);
    assert.deepEqual(body.tags,[memory.sourceTag(alpha)]);
    assert.equal(body.tags_match,'all_strict');
    return Response.json({results});
  });
  assert.equal(await memory.semantic(alpha,'回归结果'),false);
  results=[{document_id:alpha.id,tags:[memory.sourceTag(beta)]}];
  assert.equal(await memory.semantic(alpha,'回归结果'),false);
  results=[{document_id:alpha.id,tags:[memory.sourceTag(alpha)]}];
  assert.equal(await memory.semantic(alpha,'回归结果'),true);
});
