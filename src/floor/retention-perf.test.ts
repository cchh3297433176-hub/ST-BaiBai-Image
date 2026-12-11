import { EventEmitter } from 'node:events';
import { settings } from '@/state/settings';
import { appendFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { performance } from 'node:perf_hooks';
import type { STContext, STMessage } from '@/st/context';
import { bindImageRetention, noteFloorImageSaved, collectDeletedFloorImages, diagnoseImageRetention, runImageRetention } from './retention';
import { resetMissingImages } from './missingImages';
import { saveDeletionReceipt } from './deletionJournal';

function record(value: object) {
  if (process.env.PERF_REPORT) appendFileSync(process.env.PERF_REPORT, JSON.stringify(value)+'\n');
}
const instrument = vi.hoisted(() => ({ deleteImageFileOnly: vi.fn(), getContext: vi.fn() }));
vi.mock('@/floor/storage', () => ({ deleteImageFileOnly: instrument.deleteImageFileOnly }));
vi.mock('@/floor/upload', () => ({ deleteUploadedFile: vi.fn() }));
vi.mock('@/state/settings', () => ({ settings: { enabled: true, storage: { retention: { enabled: false, keepFloors: 3, idleDays: 30 } } } }));
vi.mock('@/st/context', async importOriginal => ({ ...await importOriginal<typeof import('@/st/context')>(), getContext: instrument.getContext }));
vi.mock('@/st/images', () => ({ listUserImages: async () => [], listUserImageFolders: async () => [], probeUserImage: async () => ({exists:false,size:null}), ARTIST_PREVIEW_FOLDER: 'fake-preview' }));
const pathA = 'user/images/柏宝绘_fixture/bbi_a_0_b-gold.png';
const pathB = 'user/images/柏宝绘_fixture/bbi_a_0_b-ganother.png';
const paths = [pathA, pathB];
const header = { chat_metadata: { integrity: 'fixture' } };
const avatars = Array.from({length:197}, (_,i) => 'fixture-' + i + '.png');
const rules = { enabled: true, keepFloors: 3, idleDays: 30, cleanUnmatched: false };
const receipt = (path: string) => ({ avatar: avatars[0], id:'active', integrity:'fixture', path, generationId:'fixture', state:'attached' } as const);
const msg = (extra: object = {}) => ({ mes: 'X'.repeat(8192), name: 'fixture', is_user: false, is_system: false, ...extra });

function fixture(scenario: 'branch'|'one-branch'|'group'|'absent'|'error'|'save-pending'|'owner-reappears'|'revision'|'late-reference'|'late-branch'|'sentinel'|'many-neighbors') {
  let disposition = 0, ownLists = 0, branchReads = 0;
  const stats = new Map<string,{requestCount:number,bytes:number,milliseconds:number}>();
  const body = (endpoint:string, response:unknown, status=200) => {
    const blob = JSON.stringify(response);
    const s = stats.get(endpoint) ?? {requestCount:0,bytes:0,milliseconds:0};
    ++s.requestCount;
    s.bytes += Buffer.byteLength(blob);
    stats.set(endpoint,s);
    return new Response(blob,{ status,headers:{'Content-Type':'application/json'} });
  };
  const fetchTrace = vi.fn(async (endpoint:string, input:RequestInit) => {
    const time = performance.now();
    const argv = JSON.parse(String(input?.body));
    let reply: Response;
    if (endpoint==='/api/characters/chats') {
      const own = argv.avatar_url === avatars[0];
      if(own)ownLists++;
      const list = own ? [{file_id:'active'},{file_id:'branch'},...(scenario==='late-branch'&&ownLists>1?[{file_id:'new-branch'}]:[]),...(scenario==='many-neighbors'?Array.from({length:20},(_,i)=>({file_id:'sibling-'+i})):[])] : [{file_id:'archive'}];
      reply=body(endpoint,scenario==='sentinel'&&argv.avatar_url===avatars[100]?{error:true}:list);
    } else if (endpoint==='/api/chats/get') {
      if (argv.file_name==='active') {
        disposition++;
        const renewed = scenario==='save-pending' || (scenario==='owner-reappears'&&disposition>1);
        reply=body(endpoint,[header,msg(renewed?{extra:{image:'/'+pathA}}:{})]);
      } else if (argv.file_name==='branch'||argv.file_name==='new-branch') {
        branchReads++;
        const list=scenario==='branch'||(scenario==='late-reference'&&branchReads>1)||argv.file_name==='new-branch'?paths:scenario==='one-branch'?[pathA]:[];
        reply=body(endpoint,[header,msg({swipe_info:[{extra:{media:list.map(p=>({url:'/'+p}))}}]})]);
      } else if (scenario==='error' && argv.avatar_url === avatars[100]) {
        reply=body(endpoint,[],500);
      } else reply=body(endpoint,[header,msg()]);
    } else if (endpoint==='/api/chats/group/get') {
      reply=body(endpoint,[header,msg(scenario==='group'?{extra:{image:'/'+pathA}}:{})]);
    } else throw Error('unexpected synthetic endpoint');
    stats.get(endpoint)!.milliseconds+=performance.now()-time;
    return reply;
  });
  vi.stubGlobal('fetch', fetchTrace);
  const ctx = { characters: avatars.map(avatar=>({avatar})), groups:[{id:'g',chats:['group-branch']}], characterId:0, chat:[msg() as STMessage], chatMetadata:header.chat_metadata, getCurrentChatId:()=> 'active', getRequestHeaders:()=>({}) } as unknown as STContext;
  instrument.getContext.mockReturnValue(ctx);
  return {ctx, stats, fetchTrace, valid:()=> {
    if (scenario==='revision' && fetchTrace.mock.calls.length>1) throw Error('fixture changed');
  }};
}

beforeEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); resetMissingImages(); instrument.deleteImageFileOnly.mockResolvedValue(true); });

describe('bounded request attribution on 197 synthetic characters', () => {
  it('scheduled startup stays local, then duplicate events and receipt updates coalesce into a single sweep', async () => {
    vi.useFakeTimers();
    const f=fixture('branch');
    const bus=new EventEmitter();
    instrument.getContext.mockReturnValue({...f.ctx, eventSource:bus, eventTypes:{CHAT_CHANGED:'switch',MESSAGE_SENT:'sent',MESSAGE_RECEIVED:'receive',MESSAGE_SWIPED:'swipe',MESSAGE_DELETED:'delete'}});
    const store = new Map<string,string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k,v); } });
    settings.storage.retention.enabled=true;
    try {
      bindImageRetention();
      await vi.advanceTimersByTimeAsync(31000);
      bus.emit('switch');bus.emit('switch');bus.emit('sent');bus.emit('receive');bus.emit('swipe');
      noteFloorImageSaved();
      await vi.advanceTimersByTimeAsync(11*60000);
      expect(f.fetchTrace).not.toHaveBeenCalled();
      expect(instrument.deleteImageFileOnly).not.toHaveBeenCalled();
      record({scenario:'timer-no-candidate',stats:Object.fromEntries(f.stats)});
      // Journal generation IDs must correspond to the actual image filenames.
      const first = {...receipt(pathA), generationId:'gold'};
      const second = {...receipt(pathB), generationId:'ganother'};
      for(let i=0;i<8;i++){
        saveDeletionReceipt(first);saveDeletionReceipt(second);bus.emit('delete');
      }
      await vi.advanceTimersByTimeAsync(610000);
      const firstSweep = f.stats.get('/api/characters/chats')?.requestCount;
      expect(firstSweep).toBe(1);
      expect(f.stats.get('/api/chats/get')?.requestCount).toBe(2);
      await vi.advanceTimersByTimeAsync(610000);
      expect(f.stats.get('/api/characters/chats')?.requestCount).toBe(firstSweep);
      expect(instrument.deleteImageFileOnly).not.toHaveBeenCalled();
      record({scenario:'duplicated-receipts-timer',stats:Object.fromEntries(f.stats)});
    } finally {
      settings.storage.retention.enabled=false;
      vi.useRealTimers();
    }
  });
  it('gallery diagnosis and cancelled manual confirmation each read one full inventory',async()=>{
    const f=fixture('absent');
    await diagnoseImageRetention(rules,[]);
    record({scenario:'gallery-diagnosis',caller:'diagnoseImageRetention',stats:Object.fromEntries(f.stats)});
    expect(f.stats.get('/api/characters/chats')?.requestCount).toBe(197);
    f.stats.clear();
    await runImageRetention(rules, async ()=> false);
    record({scenario:'manual-cancelled',caller:'runImageRetention',stats:Object.fromEntries(f.stats)});
    expect(f.stats.get('/api/characters/chats')?.requestCount).toBe(197);
    expect(instrument.deleteImageFileOnly).not.toHaveBeenCalled();
  });
  it('bounds the positive-only sibling walk, then re-enumerates all chats', async () => {
    const f=fixture('many-neighbors');
    await collectDeletedFloorImages(f.ctx,rules,f.valid,paths.map(receipt));
    const calls=f.fetchTrace.mock.calls;
    const listings=calls.flatMap(([url, request], i)=>
      url==='/api/characters/chats' && JSON.parse(String(request.body)).avatar_url===avatars[0]?[i]:[]);
    expect(listings).toHaveLength(2);
    expect(calls.slice(listings[0]+1,listings[1]).map(([url])=>url)).toEqual(Array(3).fill('/api/chats/get'));
    expect(instrument.deleteImageFileOnly).toHaveBeenCalledTimes(2);
  });
  it('a same-group sibling with a swipe-only positive proof avoids all other chats', async () => {
    const f=fixture('absent');
    const headerAndMessages=(file:string)=>[header,msg(file==='branch'?{swipe_info:[{extra:{media:paths.map(path=>({url:'/'+path}))}}]}:{})];
    f.fetchTrace.mockImplementation(async (endpoint,input)=>{
      expect(endpoint).toBe('/api/chats/group/get');
      const id = JSON.parse(String(input.body)).id;
      return new Response(JSON.stringify(headerAndMessages(id)),{status:200});
    });
    const group= {...f.ctx, groupId:'g', characterId:undefined, groups:[{id:'g',chats:['active','branch']}]};
    await collectDeletedFloorImages(group as STContext,rules,f.valid,
      paths.map(path=>({...receipt(path),avatar:undefined,groupId:'g'})));
    expect(f.fetchTrace.mock.calls.map(([endpoint,input]) => [endpoint,JSON.parse(String(input.body)).id])).toEqual([
      ['/api/chats/group/get','active'],['/api/chats/group/get','branch'],
    ]);
    expect(instrument.deleteImageFileOnly).not.toHaveBeenCalled();
  });
  it.each(['branch','one-branch','group','absent','error','save-pending','owner-reappears','revision','late-reference','late-branch','sentinel'] as const)('%s', async (scenario) => {
    const f=fixture(scenario);
    const t=performance.now();
    const promise=collectDeletedFloorImages(f.ctx,rules,f.valid, paths.map(receipt));
    if (scenario==='error'||scenario==='revision'||scenario==='sentinel') await expect(promise).rejects.toThrow();
    else await promise;
    const deleted=instrument.deleteImageFileOnly.mock.calls.map(([p])=>p).sort();
    if (scenario==='absent') expect(deleted).toEqual([...paths].sort());
    else if (scenario==='one-branch'||scenario==='group'||scenario==='save-pending'||scenario==='owner-reappears') expect(deleted).toEqual([pathB]);
    else expect(deleted).toEqual([]);
    record({scenario,caller:'collectDeletedFloorImages → scanImageReferences or same-owner precheck',ms:Math.round((performance.now()-t)*10)/10,stats:Object.fromEntries(f.stats),deleted:deleted.length});
  });
});
