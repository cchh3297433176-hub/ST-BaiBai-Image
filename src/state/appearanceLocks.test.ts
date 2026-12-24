import { describe, expect, it } from 'vitest';
import { applyCharTagOps, normalizeCharTagStore, createCharTagSetOp } from './charTags';
import { protectCharacter, protectLooks } from './appearanceLocks';
import { buildLibraryText } from '@/autoTag/charAnchors';

const seed = () => normalizeCharTagStore({entries:[{name:'小林',fields:{hair:'black hair, very long hair'},autoMaintain:true,tagLocks:[{field:'hair',tag:'very long hair'}]}]});
describe('局部外貌锁',()=>{
  it('保存后重载，保留长度，发型、颜色与服装随剧情变化',()=>{
    const [e] = applyCharTagOps(seed(),[createCharTagSetOp('小林','hair','short hair, red hair, ponytail')!,createCharTagSetOp('小林','outfit','sweater')!],4);
    expect(e.fields.hair).toBe('red hair, ponytail, very long hair');
    expect(e.fields.outfit).toBe('sweater');
    expect(e.history[0].to).toBe(e.fields.hair);
    expect(buildLibraryText([e],new Set(),new Set())).toContain('局部外貌锁');
    expect(normalizeCharTagStore({entries:[e]})[0].tagLocks).toEqual(seed()[0].tagLocks);
  });
  it('AI 改外貌与整串模式保留选定项',()=>{
    const [e]=seed();
    const safe = protectLooks({...e,fields:{...e.fields,hair:'short hair, braid'},nl:'She has short hair.'},e.tagLocks);
    expect(safe.nl).toBe('She has very long hair.');
    expect(safe.fields.hair).toBe('braid, very long hair');
    expect(protectLooks({...e,fields:{...e.fields,hair:''},raw:'short hair, braid'},[{field:'raw',tag:'long hair'}]).raw).toBe('braid, long hair');
  });
  it('只处理同名角色，多人不串，解锁不覆盖',()=>{
    const c={name:'小林',tag:'1.3::short_hair::, glasses',nl:''};
    expect(protectCharacter(c,seed()).tag).toBe('glasses, very long hair');
    expect(protectCharacter({...c,name:'小李'},seed()).tag).toBe(c.tag);
    expect(protectCharacter(c,[{...seed()[0],tagLocks:[]}])).toEqual(c);
  });
});
