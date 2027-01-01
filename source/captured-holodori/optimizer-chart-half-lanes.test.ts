import {expect,it} from 'vitest';
import {parseHolodoriSus,chartTickToMicroseconds} from '../../scripts/mobile-scoring/chart-source';
import {previewChartGeometry,previewHitProfile,previewLanes} from '../../scripts/mobile-scoring/preview-hit-profile';
import {chartLane,chartWidth,decodeChartGeometry,decodeChartLanes,loadChartHitEvents} from './optimizer-chart-hit-events.js';
import {renderGameChartArtwork} from './optimizer-game-chart-artwork.js';

function fixture(half=true,inactivePoint=false){
  const chart=parseHolodoriSus([
    '#VISION_SUS_FORMAT_VERSION 4.0.0','#MUSIC_ID m0001','#SCORE_LEVEL 10','#MEASURE_COUNT 1',
    '#FULL_COMBO_NOTE_COUNT 3','#TOTAL_NOTE_COUNT 3','#NORMAL_NOTE_COUNT 0','#FLICK_NOTE_COUNT 0',
    '#LONG_START_NOTE_COUNT 1','#LONG_END_NOTE_COUNT 1','#LONG_FLICK_END_NOTE_COUNT 0',
    '#LONG_RELAY_NOTE_COUNT 0','#LONG_CONTINUE_NOTE_COUNT 1','#00002:4',
    ...(half?['#000330:17000000','#0003p0:00210000']:['#000320:18000000','#0003o0:00220000']),
    ...(inactivePoint?['#000350:0057000000000000']:[]),
  ].join('\n'));
  const packed=previewLanes(chart);
  const geometry=previewChartGeometry(chart)!;
  const events={
    officialHash:'test',hitProfile:previewHitProfile(chart,'test'),
    times:Uint32Array.from(chart.events,e=>chartTickToMicroseconds(e.tick,chart.bpmChanges)),
    types:Uint8Array.from(chart.events,e=>e.noteType),lanes:decodeChartLanes(packed,chart.events.length),
  };
  return {chart,packed,geometry,events:{...events,previewGeometry:decodeChartGeometry(geometry,events)}};
}

it('preserves the existing integral preview bytes for notes and hold paths',()=>{
  const {packed,geometry,events}=fixture(false);
  expect(packed).toBe(Buffer.from([0x24,0x24,0xd1]).toString('base64'));
  expect(geometry[3]).toBe(Buffer.from([2,0,0,0,0,0,0x24,32,161,7,0,0xd1]).toString('base64'));
  expect(events.lanes).toBeInstanceOf(Uint8Array);
  expect(events.previewGeometry.holds).toEqual([[[0,2,4],[0.5,13,1]]]);
});

it('supports half-lane hold points even when every scored event is integral',()=>{
  const {packed,geometry,events}=fixture(false,true);
  expect(packed).toBe(Buffer.from([0x24,0x24,0xd1]).toString('base64'));
  expect(geometry[3]).toMatch(/^h2:/);
  expect(events.previewGeometry.holds).toEqual([[[0,2,4],[0.25,3.5,3.5],[0.5,13,1]]]);
});

it('preserves half-lane positions and widths through preview rendering and hit timing',async()=>{
  const {packed,geometry,events}=fixture();
  expect(packed).toMatch(/^h2:/);
  expect(geometry[3]).toMatch(/^h2:/);
  expect(Array.from(events.lanes,(code:number)=>[chartLane(code),chartWidth(code)]))
    .toEqual([[2.5,3.5],[2.5,3.5],[13.5,0.5]]);
  expect(events.previewGeometry.holds).toEqual([[[0,2.5,3.5],[0.5,13.5,0.5]]]);
  expect((await loadChartHitEvents({events})).holds).toEqual([{start:0,end:0.5,cue:'note-long-loop'}]);
  const artwork=renderGameChartArtwork({events})!;
  try{
    const svg=await (await fetch(artwork.url)).text();
    expect(svg).toMatch(/<rect x="89" y="[^"]+" width="54"/);
    expect(svg).toMatch(/<rect x="265" y="[^"]+" width="6"/);
  }finally{artwork.release();}
});

it('rejects truncated and invalid preview data without guessing the encoding from the length',()=>{
  const {chart,packed,geometry,events}=fixture();
  expect(decodeChartLanes(packed,2)).toBeNull();
  expect(decodeChartLanes(packed!.slice(3),3)).toBeNull();
  expect(decodeChartLanes('h2:'+Buffer.from([0,0x24]).toString('base64'),1)).toBeNull();
  expect(decodeChartLanes('h2:'+Buffer.from([27,2]).toString('base64'),1)).toBeNull();
  expect(decodeChartGeometry([...geometry.slice(0,3),geometry[3].slice(0,-4)],events)).toBeNull();
  chart.events[0].width=1.25;
  chart.previewHolds[0].points[0].lane=1.5;
  expect(previewLanes(chart)).toBeNull();
  expect(previewChartGeometry(chart)).toBeNull();
});
