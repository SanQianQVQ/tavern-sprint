import test from 'node:test';import assert from 'node:assert/strict';
const api=await import('../server/character-summary-revision.js').catch(()=>({}));
const source=`function getCacheKey(x) {return x;}
async function readCharacterData() {return parse();}
async function writeCharacterData() {}
const calculateChatSize = () => 1;
const calculateDataSize = () => 2;
const toShallow = c => ({name:c.name});
const processCharacter = async (item,directories,{shallow}) => {
 const imgFile = path.join(directories.characters, item);
 const character={name:'A'};
 return shallow ? toShallow(character) : character;
 } catch (err) {return {};}
function getCharaCardV2() {return convertToV2();}
function readFromV2() {return {};}
async function importFromYaml() {}
`;
test('summary revision tracks the mapping, not error handling, appended adapters or source mtimes',()=>{
 assert.equal(typeof api.summaryRevisionFromSources,'function');const base=api.summaryRevisionFromSources(source,'parser','helpers','dependencies');
 assert.equal(api.summaryRevisionFromSources(source.replace('return {};}', 'throw err;}')+'\nexport const adapter=2;','parser','helpers','dependencies'),base);
 assert.notEqual(api.summaryRevisionFromSources(source.replace('({name:c.name})','({name:c.title})'),'parser','helpers','dependencies'),base);
 assert.notEqual(api.summaryRevisionFromSources(source,'changed parser','helpers','dependencies'),base);
 assert.notEqual(api.summaryRevisionFromSources(source,'parser','changed helpers','dependencies'),base);
});
test('summary revision includes the world projection dependency and worker implementation',()=>{
 const base=api.summaryRevisionFromSources(source,'parser','helpers','dependencies','world-reader','worker');
 assert.notEqual(api.summaryRevisionFromSources(source,'parser','helpers','dependencies','changed world-reader','worker'),base);
 assert.notEqual(api.summaryRevisionFromSources(source,'parser','helpers','dependencies','world-reader','changed worker'),base);
});
test('summary revision includes the bounded PNG reader used by the worker',()=>{
 const base=api.summaryRevisionFromSources(source,'parser','helpers','dependencies','world-reader','worker','png-reader');
 assert.notEqual(api.summaryRevisionFromSources(source,'parser','helpers','dependencies','world-reader','worker','changed png-reader'),base);
});
