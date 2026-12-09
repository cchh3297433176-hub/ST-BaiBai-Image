import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isStPresetAvailable, listStPresetNames, requestViaExplicitDrawingApi } from './client';
import { buildAutoTagMessages } from '@/autoTag/prompt';
import { fetchDrawingWorldInfo, loadDrawingWorldBookEntries, setWorldBookSelection } from '@/autoTag/context';
import { settings, type ApiChannel } from '@/state/settings';
import type { STContext } from '@/st/context';

const nativeGenerate = vi.fn();
const staleSnapshot = vi.fn();
const historyWindow = () => ({
  mainApi:'openai',
  chatCompletionSettings: {
    chat_completion_source: 'openai', openai_model:'st-test-model', temp_openai:0.8,
    prompts: [{content:'NATIVE_PRESET_PAYLOAD'}],
  } as Record<string,unknown>,
  generateRaw: nativeGenerate,
  chat: [
    {name:'User',is_user:true,is_system:false,mes:'CHAT_HISTORY_MARKER'},
    {name:'Char',is_user:false,is_system:false,mes:'TARGET_BODY_MARKER'},
  ],
  characters: [{name:'Char',avatar:'test.png',description:'UNAPPROVED_CARD'}],
  characterId: 0,
  name1:'User', name2:'Char', getRequestHeaders:()=>({'Content-Type':'application/json'}),
  extensionSettings:{}, chatMetadata:{}, getCurrentChatId:()=> 'fixture', eventSource:{on:()=>{}},
  getWorldInfoPrompt: staleSnapshot,
} as unknown as STContext & {mainApi:string;chatCompletionSettings:Record<string,unknown>});

let ctx:ReturnType<typeof historyWindow>;
let dispatched: Record<string,unknown>[];
let worldFetches: string[];
let book: Record<string,unknown>;
let helper:(typeof globalThis & {TavernHelper?:unknown})['TavernHelper'];
const fixtureChannel={
  name:'Test channel',url:'https://fictional.invalid/v1',model:'fake-model',key:'',
  maxTokens:500, timeoutSec:15, id:'test-channel',stream:false, temperature:0.1,reasoningEffort:'',excludeParams:[],
} as ApiChannel;
const off=()=>({...settings.autoTag,contextSources:{chat:true,horae:true,worldBooks:false},worldBookSelection:{}});
beforeEach(()=>{
  ctx=historyWindow(); dispatched=[]; worldFetches=[];
  book={'1':{uid:1,comment:'允许',content:'ALLOWED_WORLD'},'2':{uid:2,comment:'未选',content:'UNSELECTED_WORLD'}};
  const getPreset = vi.fn(() => ({settings:{reasoning_effort:'min',top_p_openai:0.7,prompts:['NAMED_PRESET_PAYLOAD']}}));
  helper={getPresetNames:()=>['in_use','独立绘图'],getPreset,generate:nativeGenerate,generateRaw:nativeGenerate};
  vi.stubGlobal('TavernHelper',helper);
  vi.stubGlobal('window',{SillyTavern:{getContext:()=>ctx}});
  vi.stubGlobal('fetch',vi.fn(async(url:string,init:RequestInit)=>{
    if(url==='/api/worldinfo/list') return Response.json([{file_id:'selected'}]);
    if(url==='/api/worldinfo/get'){
      worldFetches.push(JSON.parse(String(init.body)).name);
      return Response.json({entries:book});
    }
    dispatched.push(JSON.parse(String(init.body)));
    return Response.json({choices:[{message:{content:'{"images":[],"changes":[]}'}}]});
  }));
});
afterEach(()=>{vi.unstubAllGlobals();vi.clearAllMocks();});

describe('isolated drawing transport',()=>{
  it('reads saved preset names, excluding the uncommitted pseudo-preset',()=>{
    expect(listStPresetNames()).toEqual(['独立绘图']);
    expect(isStPresetAvailable('独立绘图')).toBe(true);
    vi.stubGlobal('TavernHelper',undefined);
    expect(isStPresetAvailable('独立绘图')).toBe(null);
  });

  it('defaults to opt-out and keeps exact explicit messages on main, current and named preset routes',async()=>{
    expect(settings.autoTag.contextSources).toEqual({chat:true,horae:true,worldBooks:false});
    expect(settings.autoTag.worldBookSelection).toEqual({});
    for (const [mode,route] of [
      ['independent',{}],['current-preset',{usePreset:true}],['named-preset',{usePreset:true,presetName:'独立绘图',channel:fixtureChannel}],
    ] as const) {
      const arr=await buildAutoTagMessages(ctx,1,off(),{text:'HORAE_VISUAL',timing:'before_latest',roles:[]},undefined,null,undefined,undefined,mode);
      await requestViaExplicitDrawingApi(arr,route);
      const body=dispatched.at(-1)!;
      expect(body.messages).toEqual(arr.map(({role,content})=>({role,content})));
      const wire=JSON.stringify(body);
      expect(wire).toContain('TARGET_BODY_MARKER');
      expect(wire).toContain('HORAE_VISUAL');
      for (const marker of ['ALLOWED_WORLD','UNSELECTED_WORLD','NATIVE_PRESET_PAYLOAD','NAMED_PRESET_PAYLOAD','UNAPPROVED_CARD','contextSource','estimatedInputTokens']) expect(wire).not.toContain(marker);
    }
    expect(dispatched.at(-1)).toMatchObject({top_p:0.7,model:'fake-model'});
    expect(dispatched.at(-1)?.custom_include_body).toBe('{"reasoning_effort":"minimal"}');
    expect(worldFetches).toEqual([]);
    expect(nativeGenerate).not.toHaveBeenCalled();
    expect(staleSnapshot).not.toHaveBeenCalled();
  });

  it('allows one explicit UID in both modes and never enables additional or changed entries',async()=>{
    const [first]=await loadDrawingWorldBookEntries('selected');
    const prior=setWorldBookSelection({},'selected',[first],true);
    const o=off(); o.contextSources.worldBooks=true; o.worldBookSelection=prior;
    for (const mode of ['independent','current-preset'] as const) {
      const toSend=await buildAutoTagMessages(ctx,1,o,null,undefined,null,undefined,undefined,mode);
      await requestViaExplicitDrawingApi(toSend,mode==='independent'?{}:{usePreset:true});
      const wire=JSON.stringify(dispatched.at(-1));
      expect(wire).toContain('ALLOWED_WORLD');
      expect(wire).not.toContain('UNSELECTED_WORLD');
    }
    book['1']={uid:1,comment:'允许',content:'REUSED_UID'};
    book['3']={uid:3,comment:'新增',content:'NEW_ENTRY'};
    expect(await fetchDrawingWorldInfo(true,prior)).toBe('');
    const total=worldFetches.length;
    expect(await fetchDrawingWorldInfo(false,prior)).toBe('');
    expect(worldFetches).toHaveLength(total);
  });

  it('omits all chat and HORAE text when both switches are off',async()=>{
    const o=off();o.contextSources.chat=false;o.contextSources.horae=false;
    const msgs=await buildAutoTagMessages(ctx,1,o,{timing:'after_latest',roles:[],text:'HORAE_SECRET'});
    await requestViaExplicitDrawingApi(msgs);
    const wire=JSON.stringify(dispatched.at(-1));
    for(const text of ['CHAT_HISTORY_MARKER','TARGET_BODY_MARKER','HORAE_SECRET'])expect(wire).not.toContain(text);
  });

  it('fails closed when the named route has no separate channel or the main custom request is arbitrary',async()=>{
    const messages=[{role:'user' as const,content:'DRAWING TASK'}];
    await expect(requestViaExplicitDrawingApi(messages,{usePreset:true,presetName:'独立绘图'})).rejects.toThrow('绘图副 API');
    ctx.chatCompletionSettings= {...ctx.chatCompletionSettings,chat_completion_source:'custom',
      custom_model:'bad',custom_url:'https://example.invalid',custom_include_body:'{"messages":"unsafe"}'};
    await expect(requestViaExplicitDrawingApi(messages)).rejects.toThrow('自定义请求无法确认隔离');
    expect(dispatched).toHaveLength(0);
    expect(nativeGenerate).not.toHaveBeenCalled();
  });
});
