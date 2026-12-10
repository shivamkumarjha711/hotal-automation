import fs from 'node:fs';

function loadEnv(path = '.env') {
  if (!fs.existsSync(path)) return;
  for (const line of fs.readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
}
loadEnv();
const FRESH = process.argv.includes('--fresh');
if (FRESH && fs.existsSync('.hotel-state.json')) fs.unlinkSync('.hotel-state.json');
const BASE = process.env.HOTEL_API_BASE || 'https://ai-interview.azzurrohotels.com:3007/api/hotel/v1';
const KEY = process.env.HOTEL_API_KEY;
if (!KEY) throw new Error('Set HOTEL_API_KEY in .env');
const STATE_FILE = '.hotel-state.json';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (s, extra = '') => console.log(`[${new Date().toISOString()}] ${s}${extra ? ` ${JSON.stringify(extra)}` : ''}`);

const state = {
  cursor: 0, bookings: {}, rooms: {}, replied: [], repairsRunning: [], repairsPending: [],
  cleanersRunning: [], dirtyQueue: [], blockedRooms: [], started: false, lastBookingReport: '', lastRefresh: 0,
};
if (fs.existsSync(STATE_FILE)) {
  try { Object.assign(state, JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))); } catch {}
}
const persist = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });

async function api(method, path, body) {
  const opts = { method, headers: { Authorization: `Bearer ${KEY}`, Accept: 'application/json' } };
  if (body) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
  let response, raw, data;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      response = await fetch(`${BASE}${path}`, opts);
      raw = await response.text();
      try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw: raw.slice(0, 500) }; }
      if (response.ok) return data;
      if (response.status !== 503 || attempt === 3) throw new Error(`${method} ${path} HTTP ${response.status}: ${JSON.stringify(data)}`);
    } catch (e) { if (attempt === 3 || !/fetch|503/.test(e.message)) throw e; }
    await sleep(1200 * (attempt + 1));
  }
  throw new Error(`${method} ${path} failed after retries`);
}
const nameOf = x => String(x || '').toLowerCase();

async function refreshBookings() {
  const first = await api('GET', '/bookings');
  for (const b of first.bookings || []) state.bookings[b.booking_id] = { ...b, ...state.bookings[b.booking_id] };
  state.lastBookingReport = first.report_time || '';
  state.lastRefresh = Date.now();
  log('Refreshed booking report', { count: Object.keys(state.bookings).length, report_time: state.lastBookingReport });
  persist();
}
async function refreshRooms() {
  const data = await api('GET', '/rooms');
  for (const r of data.rooms || []) state.rooms[r.room] = r;
  return data.rooms || [];
}
function roomFits(room, booking) {
  if (!room || room.occupied_by || room.cleaner_inside || !room.clean || state.blockedRooms.includes(room.room)) return false;
  const held = Object.values(state.bookings).some(other => other.booking_id !== booking.booking_id && other.room === room.room && !['cancelled','checked_out'].includes(other.status));
  if (held) return false;
  const typeRank = { single: 1, double: 2, family: 3 };
  const needed = typeRank[booking.room_type] || 1;
  let required = needed;
  const comment = nameOf(booking.comment);
  if (/bigger bed|larger bed|more space|upgrade|larger room/.test(comment)) required = Math.max(required, 2);
  if ((booking.children || 0) >= 3) required = Math.max(required, 3);
  if ((typeRank[room.type] || 0) < required) return false;
  if (booking.step_free || /wheelchair|step[- ]?free|mobility|cane|walker/.test(comment)) {
    if (room.floor !== 1) return false;
  }
  if (/street noise|traffic noise|noise keeps|quiet room|away from noise/.test(comment) && room.floor < 3) return false;
  if (/scared of heights|fear of heights|nothing above|low floor|lower floor/.test(comment) && room.floor > 2) return false;
  return true;
}
function chooseRoom(booking) {
  const rooms = Object.values(state.rooms).filter(r => roomFits(r, booking));
  const requestedRank = { single: 1, double: 2, family: 3 }[booking.room_type] || 1;
  const comment = nameOf(booking.comment);
  const preferHigh = /street noise|traffic noise|noise keeps|quiet room|away from noise/.test(comment);
  rooms.sort((a, b) => {
    const rankA = { single: 1, double: 2, family: 3 }[a.type] || 1;
    const rankB = { single: 1, double: 2, family: 3 }[b.type] || 1;
    const surplusA = rankA - requestedRank, surplusB = rankB - requestedRank;
    return (surplusA - surplusB) || (preferHigh ? b.floor - a.floor : a.floor - b.floor) || a.room - b.room;
  });
  return rooms[0];
}
async function assignBooking(bookingId, force = false) {
  const b = state.bookings[bookingId];
  if (!b || ['cancelled', 'checked_out'].includes(b.status)) return false;
  if (b.room && !force) return false;
  let room = chooseRoom(b);
  if (!room) { log('No suitable clean room available yet', { booking_id: bookingId, guest: b.guest, status: b.status }); return false; }
  try {
    const result = await api('POST', '/assign', { booking_id: bookingId, room: room.room });
    room.occupied_by = bookingId;
    room.clean = true;
    b.room = room.room;
    log('Assigned room', { booking_id: bookingId, guest: b.guest, room: room.room, status: b.status, response: result });
    persist(); return true;
  } catch (e) { log('Assignment failed', { booking_id: bookingId, room: room.room, error: e.message }); return false; }
}
function classifyMessage(text) {
  const t = nameOf(text), topics = new Set();
  if (/broken|doesn't work|does not work|not working|no hot water|no water|shower|toilet|bathroom|leak|air.?condition|heater|light bulb|wifi|wi-fi|repair|arregl|ducha/.test(t)) topics.add('room_problem');
  if (/noise|loud|noisy|sound/.test(t)) topics.add('noise');
  if (/late|arrive.*(later|late)|delay|flight|train.*delay/.test(t)) topics.add('late_arrival');
  if (/early check.?in|arrive.*early|check.?in.*early/.test(t)) topics.add('early_checkin');
  if (/refund|money back|reimburse|compensation|money.*back|dinero.*devol/.test(t)) topics.add('refund');
  if (/lost|left .* (jacket|bag|phone|wallet|item)|missing .* (jacket|bag|phone|wallet)|forgot/.test(t)) topics.add('lost_property');
  const safety = /hurt|injur|danger|unsafe|fire|smoke|burning smell|sparking|electrical.*(smell|spark|burn)|socket.*(hot|smell|burn)|gas leak|electric shock|shock|fall|allerg|medical|emergency|wheelchair.*(stuck|access)|help me now/.test(t);
  if (safety) topics.add('safety');
  if (!topics.size) topics.add('question');
  const escalate = safety || topics.has('refund');
  let reply;
  if (safety) reply = 'I’m escalating this to the manager now. If anyone is in immediate danger, please contact emergency services and alert hotel staff at once.';
  else if (topics.has('refund')) reply = 'I’ve sent your refund request to the manager for review. I’m unable to approve or promise a refund, but the manager will follow up.';
  else if (topics.has('room_problem')) reply = 'Thank you for letting us know. I’ve requested a repair visit, and the team will attend as soon as possible.';
  else if (topics.has('noise')) reply = 'I’m sorry the noise is disturbing you. We’ll look into it and do what we can to make your stay more comfortable.';
  else if (topics.has('lost_property')) reply = 'Thanks for letting us know. I’ve passed the lost-property details to the team so they can check and get back to you.';
  else if (topics.has('late_arrival')) reply = 'Thanks for the update. We’ve noted your later arrival; please contact the desk if your plans change again.';
  else if (topics.has('early_checkin')) reply = 'Thanks for asking. Early check-in depends on room availability, so the team will confirm this as soon as possible.';
  else reply = 'Thanks for your message. We’ve received it and the hotel team will get back to you shortly.';
  return { topics: [...topics], escalate, reply, safety, repair: topics.has('room_problem') || /burning smell|sparking|electrical.*(smell|burn)/.test(t) };
}
async function replyToMessage(event) {
  const d = event.data || {}, messageId = d.message_id;
  if (!messageId || state.replied.includes(messageId)) return;
  const c = classifyMessage(d.text || '');
  try {
    const result = await api('POST', '/reply', { message_id: messageId, text: c.reply, topics: c.topics, escalate: c.escalate });
    state.replied.push(messageId);
    log('Replied to guest message', { message_id: messageId, topics: c.topics, escalate: c.escalate, response: result });
    if (c.repair) await startRepair(d.booking_id);
    persist();
  } catch (e) { log('Reply failed', { message_id: messageId, error: e.message }); }
}
async function startRepair(bookingId) {
  const b = state.bookings[bookingId];
  const roomNum = b?.room || Object.values(state.rooms).find(r => r.occupied_by === bookingId)?.room;
  if (!roomNum) { log('Repair deferred; room is not known yet', { booking_id: bookingId }); return; }
  if (state.repairsRunning.includes(roomNum) || state.repairsPending.includes(roomNum)) return;
  state.repairsPending.push(roomNum); await startNextRepair();
}
async function startNextRepair() {
  if (state.repairsRunning.length || !state.repairsPending.length) return;
  const roomNum = state.repairsPending[0];
  try {
    const result = await api('POST', '/repair', { room: roomNum });
    state.repairsPending.shift(); state.repairsRunning.push(roomNum);
    log('Repair requested', { room: roomNum, response: result }); persist();
  } catch (e) { log('Repair request failed; will retry', { room: roomNum, error: e.message }); }
}
async function cleanAvailable() {
  const rooms = Object.values(state.rooms);
  const busy = rooms.filter(r => r.cleaner_inside).length;
  const localBusy = new Set(state.cleanersRunning);
  const freeWorkers = Math.max(0, 2 - Math.max(busy, localBusy.size));
  if (!freeWorkers) return;
  const dirty = rooms.filter(r => !r.clean && !r.occupied_by && !r.cleaner_inside && !localBusy.has(r.room)).sort((a,b)=>{ const ai=state.dirtyQueue.indexOf(a.room), bi=state.dirtyQueue.indexOf(b.room); return (ai<0?1:ai)-(bi<0?1:bi) || a.room-b.room; });
  for (const r of dirty.slice(0, freeWorkers)) {
    try {
      const result = await api('POST', '/clean', { room: r.room });
      state.cleanersRunning.push(r.room); r.cleaner_inside = true;
      log('Cleaning started', { room: r.room, response: result });
      persist();
    } catch (e) { log('Cleaning request failed', { room: r.room, error: e.message }); }
  }
}
function mergeEvent(ev) {
  const d = ev.data || {};
  if (ev.type === 'booking.created') {
    state.bookings[d.booking_id] = { ...state.bookings[d.booking_id], ...d };
  } else if (ev.type === 'booking.changed') {
    state.bookings[d.booking_id] = { ...state.bookings[d.booking_id], ...d };
  } else if (ev.type === 'booking.cancelled') {
    if (state.bookings[d.booking_id]) state.bookings[d.booking_id].status = 'cancelled';
  } else if (ev.type === 'guest.arrived') {
    if (state.bookings[d.booking_id]) state.bookings[d.booking_id].status = 'waiting';
  } else if (ev.type === 'guest.checked_out') {
    const b = state.bookings[d.booking_id];
    if (b) { b.status = 'checked_out'; b.room = d.room; }
    const r = state.rooms[d.room];
    if (r) { r.occupied_by = null; r.clean = false; }
    if (!state.dirtyQueue.includes(d.room)) state.dirtyQueue.push(d.room);
  } else if (ev.type === 'cleaning.finished') {
    const r = state.rooms[d.room]; if (r) { r.clean = true; r.cleaner_inside = false; }
    state.cleanersRunning = state.cleanersRunning.filter(x => x !== d.room);
  } else if (ev.type === 'repair.finished') {
    state.repairsRunning = state.repairsRunning.filter(x => x !== d.room);
    state.repairsPending = state.repairsPending.filter(x => x !== d.room);
  }
}
async function handleNotice(text, occurredAt = '') {
  log('MANAGER NOTICE', { text, occurred_at: occurredAt });
  const t = nameOf(text);
  const roomNums = [...new Set((text.match(/\b\d{3}\b/g) || []).map(Number))];
  if (/must be empty|need to be moved|guests.*moved|move.*guest/.test(t) && roomNums.length) {
    for (const roomNum of roomNums) if (!state.blockedRooms.includes(roomNum)) state.blockedRooms.push(roomNum);
    const affected = roomNums.map(n => Object.values(state.bookings).find(b => b.room === n && !['checked_out','cancelled'].includes(b.status))).filter(Boolean);
    for (const b of affected) { const old = b.room; if (state.rooms[old]) state.rooms[old].occupied_by = null; b.room = null; }
    for (const b of affected) {
      const room = chooseRoom(b);
      if (!room) { log('Notice move could not find a suitable room', { booking_id: b.booking_id, guest: b.guest }); continue; }
      try {
        const result = await api('POST','/assign',{booking_id:b.booking_id,room:room.room});
        b.room = room.room; room.occupied_by = b.booking_id; room.clean = true;
        log('Moved guest for manager notice',{booking_id:b.booking_id,guest:b.guest,from:'notice room',room:room.room,response:result});
      } catch(e) { log('Notice move failed',{booking_id:b.booking_id,room:room.room,error:e.message}); }
    }
    persist(); return;
  }
  const roomNo = roomNums[0] || null;
  if (roomNo && /repair|broken|fix|technician/.test(t)) { await startRepair(Object.values(state.bookings).find(x=>x.room===roomNo)?.booking_id); return; }
  if (roomNo && /clean|housekeep/.test(t)) { const r=state.rooms[roomNo]; if(r&&!r.occupied_by&&!r.clean) state.dirtyQueue.unshift(roomNo); return; }
  if (/refund/.test(t)) log('Notice involves a refund; manager decision required; no promise made.');
  else log('Notice recorded for review', { rooms: roomNums });
}
async function processEvents() {
  const data = await api('GET', `/events?after=${state.cursor}`);
  for (const ev of data.events || []) {
    const d = ev.data || {};
    if (ev.type === 'notice') await handleNotice(ev.data?.text || ev.text || '', ev.occurred_at || '');
    mergeEvent(ev);
    if (ev.type === 'message.received') await replyToMessage(ev);
    if (ev.type === 'guest.arrived') await assignBooking(ev.data?.booking_id);
    if (ev.type === 'guest.checked_out') { const r = state.rooms[d.room]; if (r) { r.occupied_by = null; r.clean = false; } }
    if (ev.type === 'cleaning.finished' || ev.type === 'repair.finished') log('Task finished', { type: ev.type, room: ev.data?.room });
    state.cursor = Math.max(state.cursor, ev.seq || 0);
    persist();
  }
  if (Number.isFinite(data.next)) state.cursor = Math.max(state.cursor, data.next);
  return data;
}
async function waitForActiveDay() {
  if (!process.argv.includes('--wait')) return api('GET','/status');
  let wasFinished = false;
  while (true) {
    try {
      const status = await api('GET','/status');
      if (!status.finished) return status;
      wasFinished = true;
      log('Waiting for the final day to be started in the challenge page', { hotel_time: status.hotel_time });
    } catch (e) { log('Waiting for hotel API', { error: e.message }); }
    await sleep(wasFinished ? 8000 : 3000);
  }
}
async function startup() {
  const status = await waitForActiveDay();
  log('Connected to hotel', { hotel_time: status.hotel_time, finished: status.finished });
  if (FRESH) { state.cursor=0; state.bookings={}; state.rooms={}; state.replied=[]; state.repairsRunning=[]; state.repairsPending=[]; state.cleanersRunning=[]; state.dirtyQueue=[]; state.blockedRooms=[]; }
  const first = await api('GET','/bookings');
  for (const b of first.bookings || []) state.bookings[b.booking_id] = { ...b, ...state.bookings[b.booking_id] };
  state.lastBookingReport = first.report_time || ''; state.lastRefresh = Date.now();
  await refreshRooms();
  // Room occupancy provides IDs for existing guests; booking-created events fill in new arrivals.
  for (const r of Object.values(state.rooms)) if (r.occupied_by && !state.bookings[r.occupied_by]) state.bookings[r.occupied_by] = { booking_id:r.occupied_by, room:r.room, status:'in_house' };
  const events = await processEvents();
  // Start cleaning immediately for unoccupied dirty rooms, including rooms checked out during catch-up.
  await refreshRooms(); await cleanAvailable();
  state.started = true; persist();
  log('Startup complete', { cursor: state.cursor, hotel_time: events.hotel_time });
}
async function run() {
  await startup();
  let lastRooms=Date.now(), lastStatus=Date.now();
  while(true) {
    try {
      const events=await processEvents();
      if(Date.now()-lastRooms>20000){await refreshRooms();lastRooms=Date.now();}
      if(Date.now()-lastStatus>20000){const status=await api('GET','/status');lastStatus=Date.now();if(status.finished){log('Hotel day finished',{hotel_time:status.hotel_time});break;}}
      if(Date.now()-state.lastRefresh>5*60*1000) await refreshBookings();
      const now=String(events.hotel_time||'').match(/(\d{1,2}):(\d{2})/);
      for(const b of Object.values(state.bookings)) {
        if(!['expected','waiting','arrived'].includes(b.status)||b.room) continue;
        const hm=String(b.arrival_time||'').match(/(\d{1,2}):(\d{2})\s*(am|pm)?/i); let due=b.status==='waiting'||b.status==='arrived';
        if(hm&&now){const cv=(h,m,ap)=>{h=Number(h);if(ap?.toLowerCase()==='pm'&&h<12)h+=12;if(ap?.toLowerCase()==='am'&&h===12)h=0;return h*60+Number(m)};due ||= cv(hm[1],hm[2],hm[3])<=cv(now[1],now[2])+3;}
        if(due) await assignBooking(b.booking_id);
      }
      await startNextRepair(); await cleanAvailable(); persist();
    } catch(e) { log('Temporary loop error; will retry', { error:e.message }); await sleep(2500); }
    await sleep(1200);
  }
}
run().catch(e => { log('RUNNER ERROR', { error: e.stack || e.message }); process.exitCode = 1; });
