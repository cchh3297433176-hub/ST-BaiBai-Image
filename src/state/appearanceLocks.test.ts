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

import {parseImagePlan} from '@/autoTag/protocol';
import {serializeImageTag,parseImageTagContent} from '@/st/imageTagRegex';
const setting = () => normalizeCharTagStore({entries:[{
  name:'小林',fields:{hair:'black hair, very long hair', eyes:'blue eyes', extra:'earrings'},
  tagLocks:['very long hair','black hair','blue eyes','earrings'].map((tag,i) => ({
    field:['hair','hair','eyes','extra'][i],tag,mode:'setting',
  })),
}]});
const subject = (tag:string, nl='') => ({name:'小林',tag,nl});
describe('设定锁与画面可见性',()=>{
  it('旧锁和明确的绝对锁均忽略临时豁免',()=>{
    for(const mode of [undefined,'absolute']){
      const [e]=seed();
      const entries=normalizeCharTagStore({entries:[{...e,tagLocks:[{...e.tagLocks![0],mode}]}]});
      expect(protectCharacter({...subject('girl, short hair, wig'),hidden:['very long hair']},entries).tag)
        .toBe('girl, wig, very long hair');
    }
  });
  it('盘发隐去长度，保留发色和眼睛，重绘不变',()=>{
    const entries=setting();
    const bun=protectCharacter(subject('girl, hair_bun, very long hair, red hair','She has very long black hair in a bun.'),entries);
    expect(bun.tag).toBe('girl, hair_bun, black hair, blue eyes, earrings');
    expect(bun.nl).toBe('She has black hair in a bun.');
    expect(protectCharacter(bun,entries)).toEqual(bun);
  });
  it('清除假发与本体的冲突，摘掉恢复；不能因为误判短发而解锁',()=>{
    const entries=setting();
    const wig=protectCharacter(subject('girl, wig, pink hair, short hair, black hair, very long hair','She has very long black hair.'),entries);
    expect(wig.tag).toBe('girl, wig, pink hair, short hair, blue eyes, earrings');
    expect(wig.nl).toBe('She has short pink hair.');
    expect(protectCharacter(wig,entries)).toEqual(wig);
    const restored=protectCharacter(subject('girl, short hair, pink hair, ponytail'),entries);
    expect(restored.tag).toBe('girl, ponytail, black hair, very long hair, blue eyes, earrings');
  });
  it('手里拿着假发仍应恢复本体发长，混合锁型不串',()=>{
    const entries=setting();
    const clear=protectCharacter(subject('girl, holding wig, short red hair'),entries);
    expect(clear.tag).toContain('very long hair');
    expect(clear.tag).not.toContain('short');
    entries[0].tagLocks![0].mode='absolute';
    const mixed=protectCharacter(subject('girl, wig, short pink hair'),entries);
    expect(mixed.tag).toContain('short hair');
    expect(mixed.tag).toContain('black hair');
    expect(mixed.tag).not.toContain('pink hair');
  });
  it('临时造型不写进永久档案，其他更新继续',()=>{
    const [e]=applyCharTagOps(setting(),[createCharTagSetOp('小林','hair','pink hair, short hair, wig')!,
      createCharTagSetOp('小林','outfit','raincoat')!],8);
    expect(e.fields.hair).toBe('black hair, very long hair');
    expect(e.fields.outfit).toBe('raincoat');
    expect(e.history).toHaveLength(1);
    expect(buildLibraryText([e])).toContain('"设定锁":["black hair","very long hair"');
    expect(normalizeCharTagStore({entries:[e]})[0].tagLocks).toEqual(setting()[0].tagLocks);
  });
  it('同楼两张仅第一张遮挡，解析、写回、重载与重绘一致，其他角色不受影响',()=>{
    const entries=setting();
    const images=['P1','P2'].map((position,i)=>({position,tag:'2girls',characters:[
      {...subject('girl, hood, earrings'),hidden:i?[]:['earrings','<tag>',4]},
      {name:'小李',tag:'girl, short hair',nl:''},
    ]}));
    const plan=parseImagePlan(JSON.stringify({images}),images.map((i,k)=>({id:i.position,sourceLine:k,text:'测试'})),1,2);
    for (const [i,img] of plan.images.entries()){
      img.characters=img.characters.map(c=>protectCharacter(c,entries));
      const loaded=parseImageTagContent(serializeImageTag(img)).characters;
      expect(loaded.map(c=>protectCharacter(c,entries))).toEqual(img.characters);
      expect(loaded[0].hidden).toEqual(i?undefined:['earrings']);
      expect(loaded[0].tag.includes('earrings')).toBe(!!i);
      expect(loaded[1].tag).toBe('girl, short hair');
    }
  });
  it('半盘发、普通帽子不会隐去全部头发，闭眼不强塞瞳色',()=>{
    const result=protectCharacter(subject('girl, hair bun, half updo, hat, closed eyes, blue eyes'),setting());
    expect(result.tag).toContain('very long hair');
    expect(result.tag).toContain('black hair');
    expect(result.tag).not.toContain('blue eyes');
  });
});
