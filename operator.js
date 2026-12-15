(function(){
  'use strict';
  // Header buttons: a soft light spreads from the centre of the button you press.
  document.addEventListener('click',e=>{const b=e.target.closest&&e.target.closest('.sidebar .nav-item');if(!b||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
    const r=document.createElement('span');r.className='nav-ripple';r.setAttribute('aria-hidden','true');b.appendChild(r);r.addEventListener('animationend',()=>r.remove(),{once:true});setTimeout(()=>r.remove(),1200);});
  // Decorative floating graphics in the blue section headers.
  document.querySelectorAll('.op-head').forEach(el=>{if(!el.querySelector('.fx-ring'))el.insertAdjacentHTML('beforeend','<span class="fx-ring" aria-hidden="true"></span><span class="fx-dot d1" aria-hidden="true"></span><span class="fx-dot d2" aria-hidden="true"></span><span class="fx-dot d3" aria-hidden="true"></span>');});
  // Light / dark theme, shared with the booking site (same saved choice).
  (function(){const root=document.documentElement,btn=document.getElementById('themeToggle');if(!btn)return;
    const apply=t=>{root.dataset.theme=t;btn.setAttribute('aria-label',t==='dark'?'Switch to light mode':'Switch to dark mode');btn.setAttribute('aria-pressed',String(t==='dark'));};
    apply(root.dataset.theme==='dark'?'dark':'light');
    btn.addEventListener('click',()=>{const t=root.dataset.theme==='dark'?'light':'dark';apply(t);try{localStorage.setItem('em-theme',t);}catch(e){}});
  })();
  const SUPABASE_URL='https://feyaopefxbyhglbkqsch.supabase.co';
  const SUPABASE_PUBLISHABLE_KEY='sb_publishable_uUmsgX_dU7t2iZx8xAcv2Q_LmauaxOI';
  // The operator signs in with their own Supabase account (profiles.role = operator/admin). The session
  // lives in sessionStorage, so closing the tab signs out, and no booking data is cached in the browser.
  const operatorClient=window.supabase?.createClient(SUPABASE_URL,SUPABASE_PUBLISHABLE_KEY,{auth:{storageKey:'em-operator-auth',storage:window.sessionStorage,autoRefreshToken:true,persistSession:true}});
  const SLOT_LABELS=['9:30 AM – 10:30 AM','10:30 AM – 11:30 AM','11:30 AM – 12:30 PM','2:00 PM – 3:00 PM','3:00 PM – 4:00 PM','4:00 PM – 5:00 PM','12:30 PM – 1:30 PM'];
  const SLOT_ORDER=[0,1,2,6,3,4,5],slotRank=x=>SLOT_ORDER.indexOf(x);
  const WEEK_LEN=5;
  const INSTRUMENTS=[
    {key:'TEM',name:'Talos L120C'},{key:'ULTRA',name:'Leica UC7 Ultra Microtome'},{key:'QUANTA',name:'Quanta 200 SEM'},
    {key:'TEDPELLA',name:'Tedpella Glow Discharging Unit'},{key:'QUORUM',name:'Quorum Glow Discharging Unit'},
    {key:'GLASS',name:'Leica Glass Maker'},{key:'DRYER',name:'Leica Dryer'}
  ];
  const IDLE_LIMIT_MS=30*60*1000;

  const state={};            // bookings and maintenance blocks, keyed by instrument|date|slot (memory only)
  let holidays={};
  let remoteUser=null,remoteReady=false;
  let refreshTimer=null,idleTimer=null;

  function pad(n){return String(n).padStart(2,'0');}
  function esc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
  function dateOnly(d){return new Date(d.getFullYear(),d.getMonth(),d.getDate());}
  function iso(d){return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;}
  function addDays(d,n){const x=new Date(d);x.setDate(x.getDate()+n);return dateOnly(x);}
  // The facility runs on India Standard Time regardless of the browser's timezone.
  const IST_OFFSET=330*60000;
  function istToday(){const p=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()).split('-').map(Number);return new Date(p[0],p[1]-1,p[2]);}
  function istInstant(d,h,m){return new Date(Date.UTC(d.getFullYear(),d.getMonth(),d.getDate(),h,m)-IST_OFFSET);}
  function upcomingMonday(d=istToday()){const today=dateOnly(d),day=today.getDay();return addDays(today,day===1?7:(8-day)%7||7);}
  function bookingWindow(){
    const now=new Date(),DAY=864e5,today=istToday();
    let open=istInstant(addDays(today,-((today.getDay()+2)%7)),12,0);
    if(now<open) open=new Date(open.getTime()-7*DAY);
    let close=new Date(open.getTime()+47*36e5);
    if(now<=close) return {open,close,active:true};
    open=new Date(open.getTime()+7*DAY); close=new Date(close.getTime()+7*DAY);
    return {open,close,active:false};
  }
  function bookingCycleWeek(){const today=istToday(),day=today.getDay();return addDays(today,day===0?1:1-day);}
  function keyFor(instr,dateISO,slot){return instr+'|'+dateISO+'|'+slot;}
  function instrumentName(k){return INSTRUMENTS.find(x=>x.key===k)?.name||k;}
  function cleanDbError(message){return String(message||'').replace(/^[A-Z][A-Z_]+:\s*/,'');}
  // Neutralise spreadsheet formulas (=, +, -, @) in exported text.
  function csvSafe(v){const t=String(v??'');return /^[=+\-@\t\r]/.test(t)?"'"+t:t;}
  function save(){}          // nothing is cached in the browser on this page
  const weekStart=upcomingMonday();
  const $=id=>document.getElementById(id);
  function showToast(msg){const t=$('toast');$('toastMsg').textContent=msg;t.classList.add('show');clearTimeout(t._timer);t._timer=setTimeout(()=>t.classList.remove('show'),3200);}

  function renderOptions(){
    ['opInstrument','opInstrumentEdit'].forEach(id=>{$(id).innerHTML=INSTRUMENTS.map(i=>`<option value="${i.key}">${esc(i.name)}</option>`).join('');});
    ['opSlot','opSlotEdit'].forEach(id=>{$(id).innerHTML=SLOT_ORDER.map(i=>`<option value="${i}">${SLOT_LABELS[i]}${i===6?' · Lunch':''}</option>`).join('');});
  }

  // Everything the console shows comes from the admin-booking function (plus read-only maintenance and holiday tables).
  async function refreshOperatorData(){
    const [list,maintenance,holidayRows]=await Promise.all([
      adminBookingRequest('list'),
      operatorClient.from('maintenance_slots').select('instrument_id,session_date,slot'),
      operatorClient.from('holidays').select('holiday_date,name').gte('holiday_date',iso(addDays(new Date(),-14)))
    ]);
    Object.keys(state).forEach(k=>delete state[k]);
    (list.bookings||[]).forEach(r=>{state[keyFor(r.instrument_id,r.session_date,r.slot)]={status:'booked',id:r.booking_code||'Booked',user:r.user_name,pi:r.pi_name,phone:r.phone,email:r.email,institution:r.institution,department:r.department,userType:r.user_category,specimen:r.specimen,instr:r.instrument_id,date:r.session_date,slot:r.slot,form:r.form_path?.split('/').pop(),formPath:r.form_path,createdAt:r.created_at,remoteId:r.id};});
    if(!maintenance.error)(maintenance.data||[]).forEach(row=>{state[keyFor(row.instrument_id,row.session_date,row.slot)]={status:'maintenance',instr:row.instrument_id,date:row.session_date,slot:row.slot};});
    if(!holidayRows.error)holidays=Object.fromEntries((holidayRows.data||[]).map(h=>[h.holiday_date,h.name]));
    renderOperator();
  }

  // ---------------------------------------------------------------- users, counts, tabs
  function renderUsers(){
    const wrap=$('userList');if(!wrap)return;
    const q=($('userSearch')?.value||'').trim().toLowerCase(),map=new Map();
    Object.values(state).filter(r=>r.status==='booked').forEach(r=>{
      const key=String(r.email||r.user||'').toLowerCase();
      const u=map.get(key)||{name:r.user,email:r.email,phone:r.phone,institution:r.institution,userType:r.userType,pis:new Set(),count:0,last:''};
      u.count++;if(r.pi)u.pis.add(r.pi);
      if(r.date>=u.last){u.last=r.date;u.name=r.user||u.name;u.phone=r.phone||u.phone;u.institution=r.institution||u.institution;u.userType=r.userType||u.userType;}
      map.set(key,u);
    });
    let users=[...map.values()];const ut=$('userType')?.value||'',us=$('userSort')?.value||'name';
    if(ut)users=users.filter(u=>(u.userType==='external')===(ut==='external'));
    users.sort(us==='count'?(a,b)=>b.count-a.count||String(a.name).localeCompare(String(b.name)):us==='recent'?(a,b)=>String(b.last).localeCompare(String(a.last)):(a,b)=>String(a.name).localeCompare(String(b.name)));
    if(q)users=users.filter(u=>[u.name,u.email,u.phone,u.institution,[...u.pis].join(' ')].join(' ').toLowerCase().includes(q));
    wrap.innerHTML=users.length?`<div class="user-row user-head"><span>User</span><span>Phone</span><span>Institution</span><span>PI</span><span>Bookings</span></div>`+users.map(u=>`<div class="user-row"><div class="user-main"><b>${esc(u.name)}</b>${u.email?`<a class="user-sub" href="mailto:${esc(u.email)}">${esc(u.email)}</a>`:''}</div><span>${esc(u.phone||'—')}</span><span>${esc(u.institution||'—')}${u.userType==='external'?' <span class="ext-tag">External</span>':''}</span><span>${[...u.pis].map(esc).join(', ')||'—'}</span><span class="user-count">${u.count}</span></div>`).join(''):`<div class="empty-state">${q?'No users match your search.':'No users yet — they appear here once they have a booking.'}</div>`;
    return users.length;
  }
  function setCount(id,n){const el=$(id);if(!el)return;el.textContent=n;el.hidden=!n;}
  function renderOperator(){
    renderBookingsList();renderDashboard();
    const booked=Object.values(state).filter(r=>r.status==='booked').length;
    setCount('navCountBookings',booked);setCount('navCountUsers',renderUsers()||0);
  }

  // ---------------------------------------------------------------- dashboard + filters
  function renderDashboard(){
    const stats=$('dashStats');if(!stats)return;
    const booked=Object.values(state).filter(r=>r.status==='booked'),td=iso(istToday()),wk=iso(addDays(istToday(),6));
    const today=booked.filter(r=>r.date===td).sort((a,b)=>slotRank(a.slot)-slotRank(b.slot)),next=booked.filter(r=>r.date>td&&r.date<=wk).sort((a,b)=>a.date.localeCompare(b.date)||slotRank(a.slot)-slotRank(b.slot));
    const users=new Set(booked.map(r=>String(r.email||r.user||'').toLowerCase())).size;
    const blocks=Object.values(state).filter(r=>r.status==='maintenance'&&r.date>=td).length;
    const ICONS={today:'<path d="M8 3v3M16 3v3M4 9h16M5 5h14a1 1 0 011 1v13a1 1 0 01-1 1H5a1 1 0 01-1-1V6a1 1 0 011-1z"/><path d="M12 13v3l2 1"/>',next:'<path d="M4 12h14M13 6l6 6-6 6"/>',total:'<path d="M5 20V10M12 20V4M19 20v-7"/>',users:'<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-5.5 6-5.5s6 2.2 6 5.5"/><path d="M16 5.2a3 3 0 010 5.6M18 14.8c1.8.7 3 2.4 3 5.2"/>',blocks:'<circle cx="12" cy="12" r="8.5"/><path d="M5.5 18.5l13-13"/>'};
    stats.innerHTML=[['today','Sessions today',today.length,'Open today\u2019s list'],['next','Next 7 days',next.length,'See what is coming up'],['total','Total bookings',booked.length,'Open all bookings'],['users','Users',users,'Open the user directory'],['blocks','Upcoming blocks',blocks,'Open slot controls']].map(([k,l,n,t])=>`<button type="button" class="dash-stat s-${k}" data-stat="${k}" title="${t}"><span class="ds-ico"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[k]}</svg></span><b>${n}</b><span class="ds-label">${l}</span><span class="ds-go" aria-hidden="true">\u2192</span></button>`).join('');
    stats.querySelectorAll('[data-stat]').forEach(b=>b.addEventListener('click',()=>{const k=b.dataset.stat;
      if(k==='total')return showTab('bookings');if(k==='users')return showTab('users');if(k==='blocks')return showTab('slots');
      const box=$(k==='today'?'dashTodayBox':'dashNextBox');if(box){box.open=true;box.scrollIntoView({behavior:'smooth',block:'start'});}}));
    const SLOT_START=[570,630,690,840,900,960,750],nowMin=(()=>{const p=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',hour12:false}).formatToParts(new Date());return Number(p.find(x=>x.type==='hour').value)%24*60+Number(p.find(x=>x.type==='minute').value);})();
    const firstNext=today.find(r=>SLOT_START[r.slot]>nowMin);
    const card=(r,showDay)=>{
      const key=keyFor(r.instr,r.date,r.slot),isToday=r.date===td,st=SLOT_START[r.slot];
      const cls=isToday?(nowMin>=st&&nowMin<st+60?' is-now':r===firstNext?' is-next':nowMin>=st+60?' is-done':''):'';
      const tag=cls===' is-now'?'<span class="dash-flag now">Now</span>':cls===' is-next'?'<span class="dash-flag next">Next up</span>':'';
      return `<div class="dash-card${cls}"><div class="dash-card-time">${showDay?'<span class="dash-card-day">'+new Date(r.date+'T00:00:00').toLocaleDateString('en-IN',{weekday:'short',day:'numeric',month:'short'})+'</span>':''}${SLOT_LABELS[r.slot]}${tag}</div><div class="dash-who"><b>${esc(r.user||'Unnamed user')}</b><span class="dash-instr">${esc(instrumentName(r.instr))}</span>${r.pi?`<small>PI: ${esc(r.pi)}</small>`:''}</div><div class="dash-card-actions"><button type="button" class="dash-mini" data-dedit="${esc(key)}">Edit</button><button type="button" class="dash-mini is-danger" data-dcancel="${esc(key)}">Cancel</button></div></div>`;};
    $('dashToday').innerHTML=today.length?today.map(r=>card(r,false)).join(''):'<p class="dash-empty">No sessions today.</p>';
    const nextAll=next;
    $('dashUpcoming').innerHTML=nextAll.length?nextAll.map(r=>card(r,true)).join(''):'<p class="dash-empty">Nothing booked in the next 7 days.</p>';
    $('dashTodayCount').textContent=today.length;$('dashNextCount').textContent=nextAll.length;
    ['dashToday','dashUpcoming'].forEach(id=>{const box=$(id);box.querySelectorAll('[data-dedit]').forEach(b=>b.onclick=()=>openOperatorBooking(b.dataset.dedit));box.querySelectorAll('[data-dcancel]').forEach(b=>b.onclick=()=>deleteOperatorBooking(b.dataset.dcancel));});
    renderDashWindow();renderDashUsage();
    // Real mini-charts: sessions per day (next 7 days / last 14 days) and today's timeline.
    const dayCounts=(from,n)=>Array.from({length:n},(_,i)=>{const d=iso(addDays(from,i));return booked.filter(r=>r.date===d).length;});
    const spark=(vals,tip)=>{const max=Math.max(1,...vals),w=100,h=28,step=w/(vals.length-1||1),pts=vals.map((v,i)=>[+(i*step).toFixed(1),+(h-3-(v/max)*(h-8)).toFixed(1)]),line=pts.map((p,i)=>(i?'L':'M')+p[0]+' '+p[1]).join(' ');return `<svg class="ds-spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="${tip}"><title>${tip}</title><path d="${line} L${w} ${h} L0 ${h}Z" class="sp-fill"/><path d="${line}" class="sp-line"/></svg>`;};
    const put=(k,html)=>{const b=stats.querySelector('.s-'+k);if(b){b.classList.add('has-spark');b.insertAdjacentHTML('beforeend',html);}};
    put('next',spark(dayCounts(istToday(),7),'Sessions per day, next 7 days'));
    put('total',spark(dayCounts(addDays(istToday(),-13),14),'Sessions per day, last 14 days'));
    const order=SLOT_LABELS.map((_,i)=>i).sort((a,b)=>slotRank(a)-slotRank(b)),rows=INSTRUMENTS.filter(i=>i.key==='TEM'||i.key==='ULTRA'||today.some(r=>r.instr===i.key));
    $('dashToday').insertAdjacentHTML('afterbegin',`<div class="tl" role="group" aria-label="Today by instrument"><div class="tl-head"><span></span>${order.map(i=>`<span>${esc(SLOT_LABELS[i].split(' \u2013 ')[0])}</span>`).join('')}</div>${rows.map(ins=>`<div class="tl-row"><span class="tl-name">${esc(ins.name.replace(/ Ultra Microtome| Discharging Unit/,''))}</span>${order.map(i=>{const r=today.find(x=>x.instr===ins.key&&x.slot===i);return r?`<span class="tl-seg on" title="${esc(SLOT_LABELS[i])}: ${esc(r.user||'Booked')}"></span>`:'<span class="tl-seg"></span>';}).join('')}</div>`).join('')}</div>`);
  }

  // ---------------------------------------------------------------- dashboard: needs attention, booking window, usage
  let dashClock=null,dashMonth=null,piCache={at:0,pis:[]};
  const MONTH_NAMES=['January','February','March','April','May','June','July','August','September','October','November','December'];
  function nextMondayFrom(d){const day=d.getDay();return addDays(d,day===1?7:(8-day)%7||7);}
  function fmtLeft(ms){if(ms<=0)return 'now';const s=Math.floor(ms/1000),d=Math.floor(s/86400),h=Math.floor(s%86400/3600),m=Math.floor(s%3600/60);return d?`${d}d ${h}h ${m}m`:h?`${h}h ${m}m ${s%60}s`:`${m}m ${s%60}s`;}
  function renderDashWindow(){
    const box=$('dashWindow');if(!box)return;
    const w=bookingWindow(),today=istToday(),day=today.getDay();
    // Weeks open for booking: the NEXT Mon-Fri while the window is open or at the weekend, otherwise the current week.
    const next=w.active||day===0||day===6,monday=next?nextMondayFrom(today):addDays(today,day===0?1:1-day);
    const days=Array.from({length:WEEK_LEN},(_,i)=>iso(addDays(monday,i))),open=days.filter(d=>!holidays[d]);
    const rows=INSTRUMENTS.filter(i=>i.key==='TEM'||i.key==='ULTRA').map(ins=>{
      let booked=0,blocked=0;open.forEach(d=>SLOT_LABELS.forEach((_,s)=>{const r=state[keyFor(ins.key,d,s)];if(r&&r.status==='booked')booked++;else if(r&&r.status==='maintenance')blocked++;}));
      const cap=Math.max(1,open.length*SLOT_LABELS.length-blocked),pct=Math.round(booked/cap*100);
      return `<div class="fill-row"><div class="fill-head"><span>${esc(ins.name)}</span><b>${booked} of ${cap} slots</b></div><div class="fill-bar" role="img" aria-label="${pct}% booked"><i style="width:${Math.min(100,pct)}%"></i></div></div>`;}).join('');
    const target=w.active?w.close:w.open;
    box.innerHTML=`<div class="tile-head"><h3>Booking window</h3><span class="win-badge ${w.active?'is-open':'is-closed'}">${w.active?'Open now':'Closed'}</span></div>
      <p class="win-line">${w.active?'Closes Sunday 11:00 AM':'Opens Friday 12:00 noon'} · <b class="win-count" id="winCount" data-t="${target.getTime()}">${fmtLeft(target-Date.now())}</b></p>
      <div class="tile-sub">${next?'Next week':'This week'} · ${esc(monday.toLocaleDateString('en-IN',{day:'numeric',month:'short'}))} to ${esc(addDays(monday,WEEK_LEN-1).toLocaleDateString('en-IN',{day:'numeric',month:'short'}))}${open.length<WEEK_LEN?` · ${WEEK_LEN-open.length} holiday${WEEK_LEN-open.length===1?'':'s'}`:''}</div>${rows}
      <div class="use-sec">Day by day</div><div class="day-strip">${days.map(d=>{const hol=holidays[d];let n=0;if(!hol)INSTRUMENTS.filter(i=>i.key==='TEM'||i.key==='ULTRA').forEach(ins=>SLOT_LABELS.forEach((_,s)=>{const r=state[keyFor(ins.key,d,s)];if(r&&r.status==='booked')n++;}));const cap=2*SLOT_LABELS.length;return `<div class="day-cell${hol?' is-hol':''}" style="--p:${hol?0:Math.round(n/cap*100)}%" title="${esc(hol?'Holiday: '+hol:n+' of '+cap+' slots booked')}"><span>${esc(new Date(d+'T00:00:00').toLocaleDateString('en-IN',{weekday:'short'}))}</span><b>${hol?'Holiday':n}</b><i></i></div>`;}).join('')}</div>`;
  }
  function tickDashClock(){
    const c=$('winCount');if(c&&!$('tab-dashboard').hidden){const t=Number(c.dataset.t);c.textContent=fmtLeft(t-Date.now());if(t-Date.now()<=0)renderDashWindow();}
  }
  function startDashClock(){if(dashClock)return;dashClock=setInterval(tickDashClock,1000);setInterval(()=>{if(!$('tab-dashboard').hidden&&remoteReady)renderDashboard();},60000);}
  function monthRows(){
    const y=dashMonth.getFullYear(),m=dashMonth.getMonth(),from=y+'-'+pad(m+1)+'-01',to=iso(new Date(y,m+1,0));
    return Object.values(state).filter(r=>r.status==='booked'&&r.date>=from&&r.date<=to);
  }
  function renderDashUsage(){
    const box=$('dashUsage');if(!box)return;
    if(!dashMonth){const t=istToday();dashMonth=new Date(t.getFullYear(),t.getMonth(),1);}
    const rows=monthRows(),by=(f)=>{const m={};rows.forEach(r=>{const k=f(r);if(k)m[k]=(m[k]||0)+1;});return Object.entries(m).sort((a,b)=>b[1]-a[1]);};
    const inst=by(r=>instrumentName(r.instr)),pis=by(r=>String(r.pi||'').trim()).slice(0,5);
    const wd=[0,0,0,0,0,0,0];rows.forEach(r=>{wd[new Date(r.date+'T00:00:00').getDay()]++;});
    const wdMax=Math.max(1,...wd.slice(1,6)),days=['Mon','Tue','Wed','Thu','Fri'];
    const ext=rows.filter(r=>r.userType==='external').length;
    const bars=(list)=>{const mx=Math.max(1,...list.map(x=>x[1]));return list.map(([n,c])=>`<div class="use-row"><span title="${esc(n)}">${esc(n)}</span><div class="use-bar"><i style="width:${Math.round(c/mx*100)}%"></i></div><b>${c}</b></div>`).join('');};
    box.innerHTML=`<div class="tile-head"><h3>Usage</h3><div class="month-nav"><button type="button" class="dash-mini" data-mnav="-1" aria-label="Previous month">‹</button><span>${MONTH_NAMES[dashMonth.getMonth()]} ${dashMonth.getFullYear()}</span><button type="button" class="dash-mini" data-mnav="1" aria-label="Next month">›</button></div></div>
      ${rows.length?`<div class="use-total"><b>${rows.length}</b> session${rows.length===1?'':'s'}${ext?` · ${ext} external`:''}<button type="button" class="dash-mini" id="usageCsv">Download CSV</button></div>
      <div class="use-sec">By instrument</div>${bars(inst)}
      <div class="use-sec">Busiest days</div><div class="wd-chart">${days.map((d,i)=>`<div class="wd-col" title="${d}: ${wd[i+1]}"><em>${wd[i+1]}</em><i style="height:${Math.round(wd[i+1]/wdMax*100)}%"></i><span>${d}</span></div>`).join('')}</div>
      <div class="use-sec">Top labs (PI)</div>${bars(pis)||'<p class="dash-empty">No PI names recorded.</p>'}`:'<p class="dash-empty">No sessions in this month.</p>'}`;
    box.querySelectorAll('[data-mnav]').forEach(b=>b.onclick=()=>{dashMonth=new Date(dashMonth.getFullYear(),dashMonth.getMonth()+Number(b.dataset.mnav),1);renderDashUsage();});
    const csv=$('usageCsv');if(csv)csv.onclick=()=>{
      const head=['Booking ID','Date','Slot','Instrument','User','PI','Department','Institution','Type'];
      const lines=[head,...rows.sort((a,b)=>a.date.localeCompare(b.date)||slotRank(a.slot)-slotRank(b.slot)).map(r=>[r.id,r.date,SLOT_LABELS[r.slot],instrumentName(r.instr),r.user,r.pi,r.department,r.institution,r.userType==='external'?'External':'Internal'])].map(l=>l.map(v=>'"'+csvSafe(v).replace(/"/g,'""')+'"').join(','));
      const a=document.createElement('a');a.href=URL.createObjectURL(new Blob(['\ufeff'+lines.join('\r\n')],{type:'text/csv;charset=utf-8'}));a.download=`EM_Facility_usage_${dashMonth.getFullYear()}-${pad(dashMonth.getMonth()+1)}.csv`;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(a.href),2000);
    };
  }
  async function loadDashAttention(){
    const box=$('dashAttention');if(!box)return;
    const items=[],tdy=istToday(),yr=tdy.getFullYear(),mo=tdy.getMonth();
    // 1. the check bot
    try{
      const {data}=await operatorClient.from('watchdog_log').select('ran_at,status,checks').order('ran_at',{ascending:false}).limit(1);
      const last=(data||[])[0];
      if(last){
        (last.checks||[]).filter(c=>c.status==='fail').forEach(c=>items.push({lvl:'fail',text:`${c.label}: ${c.detail}`,tab:'system',go:'Open System'}));
        const warns=(last.checks||[]).filter(c=>c.status==='warn');
        if(warns.length)items.push({lvl:'warn',text:`The check bot has ${warns.length} thing${warns.length===1?'':'s'} to look at: ${warns.map(c=>c.label).join(', ')}.`,tab:'system',go:'Open System'});
        if(Date.now()-new Date(last.ran_at).getTime()>30*36e5)items.push({lvl:'warn',text:'The check bot has not run for over a day.',tab:'system',go:'Open System'});
      }
    }catch(e){}
    // 2. next year's holiday calendar
    const count=y=>Object.keys(holidays).filter(d=>d.startsWith(y+'-')).length;
    if(mo===11&&count(yr+1)<8)items.push({lvl:tdy.getDate()>=28?'fail':'warn',text:`The ${yr+1} holiday list is not loaded yet (${count(yr+1)} dates).`,tab:'holidays',go:'Open Holidays'});
    if(mo===0&&count(yr)<8)items.push({lvl:'fail',text:`Only ${count(yr)} holidays are loaded for ${yr}; bookings on holidays are not blocked.`,tab:'holidays',go:'Open Holidays'});
    // 3. PI names waiting for review
    try{
      if(Date.now()-piCache.at>120000){const {pis}=await adminBookingRequest('pi-list');piCache={at:Date.now(),pis:pis||[]};}
      const fresh=piCache.pis.filter(p=>p.status==='new').length;
      if(fresh)items.push({lvl:'info',text:`${fresh} new PI name${fresh===1?'':'s'} typed by students ${fresh===1?'is':'are'} waiting to be matched.`,tab:'pis',go:'Open PI Directory'});
    }catch(e){}
    items.sort((a,b)=>({fail:0,warn:1,info:2}[a.lvl]-{fail:0,warn:1,info:2}[b.lvl]));
    box.hidden=!items.length;
    box.innerHTML=items.length?`<div class="attn-head"><b>Needs attention</b><span class="dash-badge">${items.length}</span></div>`+items.map(i=>`<div class="attn-row is-${i.lvl}"><span class="attn-dot" aria-hidden="true"></span><span class="attn-text">${esc(i.text)}</span><button type="button" class="dash-mini" data-tab="${i.tab}">${esc(i.go)}</button></div>`).join(''):'';
    box.querySelectorAll('[data-tab]').forEach(b=>b.addEventListener('click',()=>showTab(b.dataset.tab)));
  }
  async function loadDashPolls(){
    const el=$('dashPolls');if(!el)return;
    try{
      const res=await adminBookingRequest('poll-list'),open=(res.polls||[]).filter(p=>p.status==='open');
      const box=$('dashPollsBox');box.hidden=!open.length;$('dashPollsCount').textContent=open.length;
      el.innerHTML=open.map(p=>{const pend=(p.pending_pis||[]).length;return `<div class="dash-row"><div><b>${esc(p.question)}</b><small>${pend?pend+' lab'+(pend===1?'':'s')+' yet to vote':'All labs have voted'}</small></div></div>`;}).join('')+'<button type="button" class="link-btn" data-tab="polls">Manage polls</button>';
      el.querySelectorAll('[data-tab]').forEach(b=>b.addEventListener('click',()=>showTab(b.dataset.tab)));
    }catch(e){$('dashPollsBox').hidden=true;}
  }
  ['bkSearch','bkInstr','bkRange','bkSort'].forEach(id=>{const el=$(id);if(el)el.addEventListener(id==='bkSearch'?'input':'change',renderBookingsList);});
  ['userType','userSort'].forEach(id=>{const el=$(id);if(el)el.addEventListener('change',renderUsers);});
  if($('bkInstr'))$('bkInstr').insertAdjacentHTML('beforeend',INSTRUMENTS.map(i=>`<option value="${i.key}">${esc(i.name)}</option>`).join(''));
  if($('dashAdd'))$('dashAdd').addEventListener('click',()=>$('btnAddOperatorBooking').click());
  const TABS=['dashboard','bookings','users','slots','holidays','pis','superusers','mail','notices','polls','system'];
  function showTab(name,push=true){
    if(!TABS.includes(name))name='dashboard';
    TABS.forEach(t=>{
      const on=t===name,btn=$('tabbtn-'+t);
      $('tab-'+t).hidden=!on;btn.classList.toggle('active',on);btn.setAttribute('aria-selected',String(on));
      if(on)btn.setAttribute('aria-current','page');else btn.removeAttribute('aria-current');
    });
    if(push&&location.hash!=='#'+name)history.replaceState(null,'','#'+name);
    if(name==='dashboard'){loadDashPolls();loadDashAttention();startDashClock();}
    if(name==='holidays')renderHolidayAdmin();
    if(name==='pis')loadPiAdmin();
    if(name==='superusers'){loadSuperUsers();loadSuperPin();}
    if(name==='mail')loadMail();
    if(name==='system'){loadRetentionLog();loadWatchdog();loadDataBackup();loadHealLog();}
    if(name==='notices')loadNotices();
    if(name==='polls')loadPolls();
    window.scrollTo(0,0);
  }

  // ---------------------------------------------------------------- notifications (ticker on the booking site)
  const NOTICE_TYPES={general:'General',workshop:'Workshop',maintenance:'Maintenance',important:'Important'};
  let notices=[];
  function noticeStatus(n){
    if(!n.active)return ['Hidden','is-hidden'];
    if(n.expires_at&&new Date(n.expires_at)<=new Date())return ['Expired','is-expired'];
    if(n.starts_at&&new Date(n.starts_at)>new Date())return ['Scheduled','is-scheduled'];
    return ['Live','is-live'];
  }
  function safeHttpUrl(v){try{const u=new URL(String(v||'').trim());return u.protocol==='https:'||u.protocol==='http:'?u.toString():'';}catch{return '';}}
  function renderNoticePreview(){
    const el=$('noticePreview'),msg=$('noticeMessage').value.trim(),type=$('noticeCategory').value;
    $('noticeCount').textContent=$('noticeMessage').value.length;
    el.innerHTML=msg?`<span class="notice-tag notice-${esc(type)}">${esc(NOTICE_TYPES[type])}</span>${esc(msg)}`:'<span class="op-notice-empty">Your message appears here as it will on the site.</span>';
  }
  function renderNotices(){
    const wrap=$('noticeList');
    wrap.innerHTML=notices.length?notices.map(n=>{const [label,cls]=noticeStatus(n);return `<div class="notice-admin-row"><div class="notice-admin-main"><span class="notice-tag notice-${esc(n.category)}">${esc(NOTICE_TYPES[n.category]||'General')}</span><span class="notice-admin-text">${esc(n.message)}</span><div class="notice-admin-meta"><span class="notice-status ${cls}">${label}</span>${n.expires_at?` · until ${esc(new Date(n.expires_at).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric',timeZone:'Asia/Kolkata'}))}`:''}${n.link_url?' · has link':''}</div></div><div class="notice-admin-actions"><button class="btn btn-secondary" type="button" data-notice-toggle="${esc(n.id)}">${n.active?'Hide':'Show'}</button><button class="btn btn-secondary" type="button" data-notice-delete="${esc(n.id)}">Delete</button></div></div>`;}).join(''):'<div class="empty-state">No notifications yet. Publish one above and it will scroll across the booking site.</div>';
    wrap.querySelectorAll('[data-notice-toggle]').forEach(b=>b.onclick=()=>toggleNotice(b.dataset.noticeToggle));
    wrap.querySelectorAll('[data-notice-delete]').forEach(b=>b.onclick=()=>deleteNotice(b.dataset.noticeDelete));
  }
  async function loadNotices(){
    const wrap=$('noticeList');
    try{const {announcements}=await adminBookingRequest('announcement-list');notices=announcements||[];renderNotices();}
    catch(error){
      console.error('Notifications failed to load',error);
      const missing=/announcements/i.test(error.message||'');
      wrap.innerHTML=`<div class="empty-state">${esc(missing?'The notifications table is not set up yet. Run supabase/announcements.sql in the Supabase SQL Editor.':(error.message||'Could not load notifications.'))}</div>`;
    }
  }
  function noticeBody(n,over={}){return {id:n.id,message:n.message,category:n.category,link_url:n.link_url||'',expires_on:n.expires_at?new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata'}).format(new Date(n.expires_at)):'',active:n.active,...over};}
  async function toggleNotice(id){
    const n=notices.find(x=>x.id===id);if(!n)return;
    try{await adminBookingRequest('announcement-save',noticeBody(n,{active:!n.active}));await loadNotices();showToast(n.active?'Notification hidden.':'Notification is live again.');}
    catch(error){console.error(error);showToast(error.message||'Could not update the notification.');}
  }
  async function deleteNotice(id){
    const n=notices.find(x=>x.id===id);if(!n||!confirm('Delete this notification? It will disappear from the booking site.'))return;
    try{await adminBookingRequest('announcement-delete',{id});await loadNotices();showToast('Notification deleted.');}
    catch(error){console.error(error);showToast(error.message||'Could not delete the notification.');}
  }
  async function publishNotice(){
    const message=$('noticeMessage').value.trim(),link=$('noticeLink').value.trim(),btn=$('noticePublish');
    if(!message){showToast('Write the message first.');$('noticeMessage').focus();return;}
    if(link&&!safeHttpUrl(link)){showToast('The link must be a full address starting with https://');$('noticeLink').focus();return;}
    btn.disabled=true;
    try{
      await adminBookingRequest('announcement-save',{message,category:$('noticeCategory').value,link_url:link,expires_on:$('noticeExpires').value||null,active:true});
      $('noticeMessage').value='';$('noticeLink').value='';$('noticeExpires').value='';$('noticeCategory').value='general';renderNoticePreview();
      await loadNotices();showToast('Published. It now scrolls across the booking site.');
    }catch(error){console.error(error);showToast(error.message||'Could not publish the notification.');}
    finally{btn.disabled=false;}
  }

  // ---------------------------------------------------------------- polls
  let polls=[],piTotal=0;
  function pollEnded(p){return p.status==='closed'||(p.closes_at&&new Date(p.closes_at)<=new Date());}
  function pollTally(p){
    const counts=new Map(p.options.map(o=>[o.id,0]));
    p.votes.forEach(v=>counts.set(v.option_id,(counts.get(v.option_id)||0)+1));
    const total=p.votes.length;
    return {total,rows:p.options.map(o=>({id:o.id,label:o.label,votes:counts.get(o.id)||0})).sort((a,b)=>b.votes-a.votes)};
  }
  function renderPolls(){
    const wrap=$('pollAdminList');
    setCount('navCountPolls',polls.filter(p=>!pollEnded(p)).length);
    if(!polls.length){wrap.innerHTML='<div class="panel op-card"><div class="empty-state">No polls yet. Create one above and it will appear on the booking site.</div></div>';return;}
    wrap.innerHTML=polls.map(p=>{
      const {total,rows}=pollTally(p),ended=pollEnded(p),top=rows[0]&&rows[0].votes>0?rows[0]:null,tie=top&&rows.filter(r=>r.votes===top.votes).length>1;
      const lead=!total?'No votes yet.':tie?`Tie for first place at ${top.votes} lab vote${top.votes===1?'':'s'}.`:`${ended?'Winner':'Leading'}: <b>${esc(top.label)}</b> with ${top.votes} of ${total} lab vote${total===1?'':'s'} (${Math.round(top.votes/total*100)}%).`;
      const pending=(p.pending_pis||[]);
      const waiting=!ended&&pending.length?`<details class="poll-pending"><summary>Labs yet to vote (${pending.length})</summary><div>${pending.map(esc).join(' · ')}</div></details>`:'';
      const bars=rows.map(r=>{const pct=total?Math.round(r.votes/total*100):0;return `<div class="poll-bar-row"><div class="poll-bar-label"><span>${esc(r.label)}</span><span>${r.votes} · ${pct}%</span></div><div class="poll-bar"><div class="poll-bar-fill${top&&!tie&&r.id===top.id?' is-top':''}" style="width:${pct}%"></div></div></div>`;}).join('');
      return `<div class="panel op-card poll-admin-card"><div class="poll-admin-head"><div><span class="poll-status ${ended?'is-closed':'is-open'}">${ended?'Closed':'Open'}</span><h3>${esc(p.question)}</h3>${p.description?`<p class="poll-admin-desc">${esc(p.description)}</p>`:''}<div class="poll-admin-meta">${total} of ${piTotal||'?'} lab${piTotal===1?'':'s'} voted (one vote per PI)${p.closes_at?` · closes ${esc(new Date(p.closes_at).toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric',timeZone:'Asia/Kolkata'}))}`:''}${p.users_only?' · users with a booking only':' · open to anyone with an email'}</div></div><div class="poll-admin-actions"><button class="btn btn-secondary" type="button" data-poll-toggle="${esc(p.id)}">${p.status==='open'&&!ended?'Close':'Reopen'}</button><button class="btn btn-secondary" type="button" data-poll-csv="${esc(p.id)}"${total?'':' disabled'}>Download votes</button><button class="btn btn-secondary" type="button" data-poll-delete="${esc(p.id)}">Delete</button></div></div><div class="poll-bars">${bars}</div><div class="poll-lead">${lead}</div>${waiting}</div>`;
    }).join('');
    wrap.querySelectorAll('[data-poll-toggle]').forEach(b=>b.onclick=()=>togglePoll(b.dataset.pollToggle));
    wrap.querySelectorAll('[data-poll-delete]').forEach(b=>b.onclick=()=>deletePoll(b.dataset.pollDelete));
    wrap.querySelectorAll('[data-poll-csv]').forEach(b=>b.onclick=()=>downloadPollVotes(b.dataset.pollCsv));
  }
  async function loadPolls(){
    try{const res=await adminBookingRequest('poll-list');polls=res.polls||[];piTotal=res.pi_total||0;renderPolls();}
    catch(error){
      console.error('Polls failed to load',error);
      const missing=/polls|poll_/i.test(error.message||'');
      $('pollAdminList').innerHTML=`<div class="panel op-card"><div class="empty-state">${esc(missing?'The polls tables are not set up yet. Run supabase/polls.sql in the Supabase SQL Editor.':(error.message||'Could not load polls.'))}</div></div>`;
    }
  }
  function addPollOptionInput(value=''){
    const wrap=$('pollOptions');if(wrap.children.length>=8)return;
    const input=document.createElement('input');input.type='text';input.maxLength=120;input.value=value;input.placeholder=`Option ${wrap.children.length+1}`;input.setAttribute('aria-label',`Option ${wrap.children.length+1}`);
    wrap.appendChild(input);$('pollAddOption').hidden=wrap.children.length>=8;
  }
  function resetPollForm(){['pollQuestion','pollDescription','pollCloses'].forEach(id=>{$(id).value='';});$('pollUsersOnly').checked=false;$('pollOptions').innerHTML='';addPollOptionInput();addPollOptionInput();addPollOptionInput();$('pollAddOption').hidden=false;}
  async function publishPoll(){
    const question=$('pollQuestion').value.trim(),options=[...$('pollOptions').querySelectorAll('input')].map(i=>i.value.trim()).filter(Boolean),btn=$('pollPublish');
    if(question.length<3){showToast('Write the question first.');$('pollQuestion').focus();return;}
    if(options.length<2){showToast('Add at least two options.');return;}
    btn.disabled=true;
    try{
      await adminBookingRequest('poll-save',{question,description:$('pollDescription').value.trim(),options,closes_on:$('pollCloses').value||null,users_only:$('pollUsersOnly').checked});
      resetPollForm();await loadPolls();showToast('Poll published. It now appears on the booking site.');
    }catch(error){console.error(error);showToast(error.message||'Could not publish the poll.');}
    finally{btn.disabled=false;}
  }
  async function togglePoll(id){
    const p=polls.find(x=>x.id===id);if(!p)return;const open=p.status==='open'&&!pollEnded(p);
    if(open&&!confirm('Close this poll? Users will no longer be able to vote and the final result becomes visible to everyone.'))return;
    try{await adminBookingRequest('poll-status',{id,status:open?'closed':'open'});await loadPolls();showToast(open?'Poll closed.':'Poll reopened.');}
    catch(error){console.error(error);showToast(error.message||'Could not update the poll.');}
  }
  async function deletePoll(id){
    const p=polls.find(x=>x.id===id);if(!p||!confirm(`Delete this poll and its ${p.votes.length} vote(s)? This cannot be undone.`))return;
    try{await adminBookingRequest('poll-delete',{id});await loadPolls();showToast('Poll deleted.');}
    catch(error){console.error(error);showToast(error.message||'Could not delete the poll.');}
  }
  function downloadPollVotes(id){
    const p=polls.find(x=>x.id===id);if(!p)return;
    const label=new Map(p.options.map(o=>[o.id,o.label])),rows=[['Question','Option','PI / Lab','Name','Email','Voted at']];
    p.votes.forEach(v=>rows.push([p.question,label.get(v.option_id)||'',v.voter_pi||'',v.voter_name,v.voter_email,v.created_at]));
    const csv=rows.map(r=>r.map(v=>'"'+csvSafe(v).replaceAll('"','""')+'"').join(',')).join('\n');
    const a=document.createElement('a'),url=URL.createObjectURL(new Blob([csv],{type:'text/csv'}));a.href=url;a.download='EM_Facility_Poll_Votes.csv';a.click();URL.revokeObjectURL(url);
  }

  // ---------------------------------------------------------------- sign in / sign out
  function resetIdleTimer(){clearTimeout(idleTimer);idleTimer=setTimeout(()=>forceLogout('Signed out after 30 minutes of inactivity.'),IDLE_LIMIT_MS);}
  function showLogin(message){
    $('opConsole').hidden=true;$('opLogin').hidden=false;
    $('opLoginMsg').textContent=message||'';
    $('opLoginPassword').value='';
    ($('opLoginEmail').value?$('opLoginPassword'):$('opLoginEmail')).focus();
  }
  async function showConsole(user){
    remoteUser=user;remoteReady=true;
    const who=(user.email||'').split('@')[0]||'Operator';
    {const nice=who.replace(/[._-]+/g,' ').replace(/\b[a-z]/g,c=>c.toUpperCase());const h=document.getElementById('dashHeading'),e=document.getElementById('dashEyebrow');if(h)h.textContent='Welcome, '+nice;if(e)e.textContent='Dashboard';}
    $('opUserEmail').textContent=user.email||'';$('opUserName').textContent=who;
    $('opAvatar').textContent=(who.match(/[a-z0-9]/gi)||['?']).slice(0,2).join('').toUpperCase();
    $('opLogin').hidden=true;$('opConsole').hidden=false;
    // A failing data call must not lock operators out: the System tab is how they diagnose it.
    try{await refreshOperatorData();}catch(e){if(e.status===401)throw e;console.error('First load failed',e);showToast('Some data could not be loaded yet. Retrying automatically; the System tab shows what is wrong.');}
    showTab(location.hash.slice(1),false);
    clearInterval(refreshTimer);refreshTimer=setInterval(()=>{if(!document.hidden)refreshOperatorData().catch(e=>console.error('Refresh failed',e));},30000);
    resetIdleTimer();
  }
  // Sign out: end the session and wipe every booking from memory and from the page.
  function forceLogout(message){
    clearInterval(refreshTimer);clearTimeout(idleTimer);
    remoteUser=null;remoteReady=false;holidays={};Object.keys(state).forEach(k=>delete state[k]);
    ['operatorBookings','userList','piDirectoryList','holidayList','holidaySyncStatus','noticeList','pollAdminList'].forEach(id=>{const el=$(id);if(el)el.innerHTML='';});
    ['operatorBookingModal','piModal'].forEach(id=>$(id).classList.remove('show'));
    operatorClient?.auth.signOut();
    showLogin(message);
  }
  async function signIn(event){
    event.preventDefault();
    const email=$('opLoginEmail').value.trim(),password=$('opLoginPassword').value,button=$('opLoginSubmit');
    if(!email||!password)return;
    if(!operatorClient){$('opLoginMsg').textContent='The sign-in service did not load. Please reload the page.';return;}
    button.disabled=true;$('opLoginMsg').textContent='';
    try{
      const {data,error}=await operatorClient.auth.signInWithPassword({email,password});
      if(error)throw Object.assign(new Error('Incorrect email or password.'),{status:401});
      await adminBookingRequest('verify');   // 401 here means a valid account that is not an operator
      await showConsole(data.user);
    }catch(error){
      console.error('Operator sign-in failed',error);
      if(error.status!==401){operatorClient.auth.signOut();showLogin(error.message||'Could not sign in. Please try again.');}
      else if(!$('opLoginMsg').textContent)showLogin(error.message);
    }finally{button.disabled=false;}
  }

  let editingOperatorBookingKey=null;
  function renderBookingsList(){const wrap=document.getElementById('operatorBookings');if(!wrap)return;const all=Object.entries(state).filter(([,r])=>r.status==='booked'),fq=($('bkSearch')?.value||'').trim().toLowerCase(),fi=$('bkInstr')?.value||'',fr=$('bkRange')?.value||'all',fs=$('bkSort')?.value||'asc',td=iso(istToday()),wk=iso(addDays(istToday(),6));let rows=all.filter(([,r])=>(!fi||r.instr===fi)&&(!fq||[r.id,r.user,r.pi,r.email,r.institution].join(' ').toLowerCase().includes(fq))&&(fr==='all'||(fr==='upcoming'&&r.date>=td)||(fr==='today'&&r.date===td)||(fr==='week'&&r.date>=td&&r.date<=wk)||(fr==='past'&&r.date<td)));rows.sort((a,b)=>(a[1].date.localeCompare(b[1].date)||slotRank(a[1].slot)-slotRank(b[1].slot))*(fs==='desc'?-1:1));if($('bkCount'))$('bkCount').textContent=rows.length===all.length?all.length+' bookings':rows.length+' of '+all.length+' bookings';wrap.innerHTML=rows.length?rows.map(([key,r])=>`<div class="operator-row"><b>${esc(r.id)}</b><span>${esc(r.date)} · ${SLOT_LABELS[r.slot]}</span><span>${esc(instrumentName(r.instr))}</span><span>${esc(r.user)} / ${esc(r.pi)}${r.userType==='external'?` · <span class="ext-tag" title="${esc(r.institution||'')}">External</span>`:''}</span><div class="op-row-actions">${r.formPath==='expired'?'<span class="operator-form-missing" title="Deleted automatically after the retention period; a backup was emailed to the admin">Form removed (backed up)</span>':r.formPath&&r.formPath!=='operator-entry'?`<button class="btn btn-secondary operator-form-download" data-key="${esc(key)}">Download Form</button>`:'<span class="operator-form-missing">No uploaded form</span>'}<button class="btn btn-secondary operator-edit" data-key="${esc(key)}">Edit</button><button class="btn btn-secondary operator-delete" data-key="${esc(key)}">Delete</button></div></div>`).join(''):'<div class="empty-state">No bookings in this browser.</div>';wrap.querySelectorAll('.operator-form-download').forEach(b=>b.onclick=()=>downloadBookingForm(b.dataset.key));wrap.querySelectorAll('.operator-edit').forEach(b=>b.onclick=()=>openOperatorBooking(b.dataset.key));wrap.querySelectorAll('.operator-delete').forEach(b=>b.onclick=()=>deleteOperatorBooking(b.dataset.key));const bulkButton=document.getElementById('btnBulkExportForms');if(bulkButton){bulkButton.disabled=bookingWindow().active;bulkButton.title=bulkButton.disabled?'Available after the booking window closes Sunday at 11:00 AM':'';}}
  function openOperatorBooking(key=null){editingOperatorBookingKey=key;const r=key?state[key]:null;document.getElementById('operatorBookingTitle').textContent=r?'Edit Booking':'Add Booking';document.getElementById('opUser').value=r?.user||'';document.getElementById('opPi').value=r?.pi||'';document.getElementById('opEmail').value=r?.email||'';document.getElementById('opDateEdit').value=r?.date||iso(weekStart);document.getElementById('opSlotEdit').value=String(r?.slot??0);document.getElementById('opInstrumentEdit').value=r?.instr||'TEM';document.getElementById('operatorBookingModal').classList.add('show');}
  async function adminBookingRequest(action,booking,retried=false){
    if(!operatorClient)throw new Error('Booking service is not available');
    const {data:{session}}=await operatorClient.auth.getSession();
    if(!session?.access_token){const error=new Error('Please sign in to the Operator Console.');error.status=401;throw error;}
    let response;
    try{
      response=await fetch(SUPABASE_URL+'/functions/v1/admin-booking',{
        method:'POST',
        signal:AbortSignal.timeout(60000),
        headers:{
          'Content-Type':'application/json',
          apikey:SUPABASE_PUBLISHABLE_KEY,
          Authorization:`Bearer ${session.access_token}`
        },
        body:JSON.stringify({action,booking})
      });
    }catch(e){throw new Error(e&&e.name==='TimeoutError'?'The service took too long to answer. Please try again.':'Could not reach the service. Check the connection and try again.');}
    const result=await response.json().catch(()=>({}));
    if(response.status===401){
      // A momentary sign-in hiccup must not throw the operator out mid-edit: refresh the session and try once more.
      if(!retried){try{const {data:r}=await operatorClient.auth.refreshSession();if(r&&r.session)return adminBookingRequest(action,booking,true);}catch(e){}}
      const error=new Error('Operator access denied or expired. Please sign in again.');error.status=401;forceLogout(error.message);throw error;
    }
    if(!response.ok)throw new Error(result.error||`Admin booking request failed (${response.status})`);
    return result;
  }
  async function downloadBookingForm(key){
    const booking=state[key];
    if(!booking?.remoteId||!booking.formPath){showToast('No uploaded form is available for this booking.');return;}
    try{
      const {signedUrl}=await adminBookingRequest('download-form',{id:booking.remoteId});
      const link=document.createElement('a');
      link.href=signedUrl;
      link.rel='noopener';
      link.hidden=true;
      document.body.appendChild(link);
      link.click();
      link.remove();
    }catch(error){
      console.error('Booking form download failed',error);
      showToast(error.message||'Booking form could not be downloaded.');
    }
  }
  async function downloadBookingFormsZip(){
    const button=document.getElementById('btnBulkExportForms');
    if(bookingWindow().active){showToast('Bulk form download is available after the booking window closes Sunday at 11:00 AM.');return;}
    if(typeof window.JSZip!=='function'){showToast('ZIP support did not load. Refresh the page and try again.');return;}
    button.disabled=true;
    button.textContent='Preparing ZIP…';
    try{
      const startDate=bookingCycleWeek(),endDate=addDays(startDate,WEEK_LEN-1);
      const {files,missing}=await adminBookingRequest('bulk-download-forms',{start_date:iso(startDate),end_date:iso(endDate)});
      if((missing||[]).length)showToast(`${missing.length} form${missing.length===1?' is':'s are'} missing from storage and not in the ZIP: ${missing.join(', ')}`);
      if(!files.length){showToast('No uploaded booking forms were found for this booking week.');return;}
      const zip=new window.JSZip();
      for(const file of files){
        const response=await fetch(file.signedUrl);
        if(!response.ok)throw new Error(`Could not download ${file.userName}'s form (${response.status})`);
        const safeName=file.userName.replace(/[<>:"/\\|?*\x00-\x1F]/g,'_').trim()||'User';
        const safeCode=file.bookingCode.replace(/[^a-zA-Z0-9_-]/g,'_');
        const originalName=file.originalName.replace(/[<>:"/\\|?*\x00-\x1F]/g,'_').split('/').pop()||'booking-form';
        zip.file(`${safeName}_${safeCode}_${file.sessionDate}_${originalName}`,await response.arrayBuffer());
      }
      const blob=await zip.generateAsync({type:'blob',compression:'STORE'});
      const link=document.createElement('a');
      const downloadUrl=URL.createObjectURL(blob);
      link.href=downloadUrl;
      link.download=`EM_Facility_Booking_Forms_${iso(bookingCycleWeek())}.zip`;
      link.hidden=true;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(()=>URL.revokeObjectURL(downloadUrl),1000);
      showToast(`${files.length} booking form${files.length===1?'':'s'} downloaded as ZIP.`);
    }catch(error){
      console.error('Bulk booking form download failed',error);
      showToast(error.message||'Booking forms could not be downloaded.');
    }finally{
      button.textContent='Download Booking Forms (ZIP)';
      renderOperator();
    }
  }
  async function saveOperatorBooking(){const date=document.getElementById('opDateEdit').value,slot=Number(document.getElementById('opSlotEdit').value),instr=document.getElementById('opInstrumentEdit').value;if(!remoteUser){showToast('Remote session is not ready. Please reload and try again.');return;}if(!date||!document.getElementById('opUser').value.trim()||!document.getElementById('opPi').value.trim()||!document.getElementById('opEmail').value.trim()){showToast('Complete the booking details first.');return;}const key=keyFor(instr,date,slot),existing=state[key];if(existing?.status==='booked'&&key!==editingOperatorBookingKey){showToast('That instrument slot is already booked.');return;}const old=editingOperatorBookingKey?state[editingOperatorBookingKey]:null;const booking={id:old?.remoteId,user_id:remoteUser.id,instrument_id:instr,session_date:date,slot,user_name:document.getElementById('opUser').value.trim(),pi_name:document.getElementById('opPi').value.trim(),email:document.getElementById('opEmail').value.trim(),phone:old?.phone||'',institution:old?.institution||'',specimen:old?.specimen||'Operator booking'};try{const remote=await adminBookingRequest('upsert',booking);state[key]={status:'booked',id:remote.booking_code||old?.id||'Admin booking',remoteId:remote.id,user:booking.user_name,pi:booking.pi_name,email:booking.email,phone:booking.phone,institution:booking.institution,specimen:booking.specimen,instr,date,slot,form:'Operator entry',createdAt:remote.created_at||new Date().toISOString()};if(editingOperatorBookingKey&&editingOperatorBookingKey!==key)delete state[editingOperatorBookingKey];save();document.getElementById('operatorBookingModal').classList.remove('show');renderOperator();showToast('Admin booking saved remotely.');}catch(error){console.error(error);showToast(cleanDbError(error.message)||'Remote booking could not be saved.');}}
  async function deleteOperatorBooking(key){const r=state[key];if(!r||!confirm(`Delete booking ${r.id}?`))return;try{if(r.remoteId)await adminBookingRequest('delete',{id:r.remoteId});delete state[key];save();renderOperator();showToast('Booking deleted.');}catch(error){console.error(error);showToast('Remote booking could not be deleted.');}}

  // Operator: Super Users (may book the reserved 9:30 AM / 12:30 PM slots, 24 h ahead)
  let superUsers=[];
  async function loadSuperPin(){
    const el=$('suPinStatus');if(!el)return;
    const {data,error}=await operatorClient.rpc('super_user_pin_status');
    if(error){el.textContent=/super_user_pin_status/i.test(error.message||'')?'The PIN feature is not set up yet. Run supabase/super_user_pin.sql in the Supabase SQL Editor.':(error.message||'Could not check the PIN.');el.className='op-hint';return;}
    el.innerHTML=data?`A PIN is set (last changed ${esc(new Date(data).toLocaleString('en-GB',{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}))}).`:'<b>No PIN is set yet.</b> Super Users cannot book the reserved slots until you set one.';
  }
  if($('suPinSet'))$('suPinSet').onclick=async()=>{
    const pin=$('suPin').value.trim();
    if(!/^[0-9]{4,8}$/.test(pin)){showToast('The PIN must be 4 to 8 digits.');return;}
    const {error}=await operatorClient.rpc('set_super_user_pin',{p_pin:pin});
    if(error){showToast(error.message||'Could not set the PIN.');return;}
    $('suPin').value='';await loadSuperPin();showToast('Super User PIN saved.');
  };
  async function loadSuperUsers(){
    const wrap=$('suList');if(!wrap)return;
    const {data,error}=await operatorClient.from('super_users').select('id,name,pi_initials,active').order('name');
    if(error){console.error('Super Users failed',error);wrap.innerHTML=`<div class="empty-state">${esc(/super_users/i.test(error.message||'')?'The Super Users table is not set up yet. Run supabase/super_users.sql in the Supabase SQL Editor.':(error.message||'Could not load Super Users.'))}</div>`;return;}
    superUsers=data||[];
    operatorClient.from('pis').select('name').order('name').then(({data:p})=>{const dl=$('suPiList');if(dl&&p)dl.innerHTML=p.map(x=>`<option value="${esc(x.name.replace(/^(Dr\.?|Prof\.?)\s+/i,''))}"></option>`).join('');});
    wrap.innerHTML=superUsers.length?superUsers.map(u=>`<div class="su-row${u.active?'':' is-off'}" data-id="${esc(u.id)}"><input type="text" class="su-n" maxlength="80" value="${esc(u.name)}" aria-label="Name"><input type="text" class="su-p" maxlength="80" value="${esc(u.pi_initials)}" aria-label="PI"><div class="su-actions"><button type="button" class="btn btn-secondary su-save">Save</button><button type="button" class="btn btn-secondary su-toggle">${u.active?'Pause':'Enable'}</button><button type="button" class="btn btn-secondary su-del">Remove</button></div></div>`).join(''):'<div class="empty-state">No Super Users yet. Add one above.</div>';
    wrap.querySelectorAll('.su-row').forEach(row=>{
      const id=row.dataset.id,u=superUsers.find(x=>x.id===id);
      row.querySelector('.su-save').onclick=()=>saveSuperUser(id,{name:row.querySelector('.su-n').value.trim(),pi_initials:row.querySelector('.su-p').value.trim()},'Saved.');
      row.querySelector('.su-toggle').onclick=()=>saveSuperUser(id,{active:!u.active},u.active?'Paused — they can no longer book reserved slots.':'Enabled.');
      row.querySelector('.su-del').onclick=async()=>{if(!confirm(`Remove ${u.name} (${u.pi_initials}) from the Super Users?`))return;const {error:e}=await operatorClient.from('super_users').delete().eq('id',id);if(e){showToast(e.message||'Could not remove.');return;}await loadSuperUsers();showToast('Removed.');};
    });
  }
  async function saveSuperUser(id,patch,msg){
    if('name' in patch&&(patch.name.length<2||!patch.pi_initials)){showToast('Enter both the name and the PI.');return;}
    const {error}=await operatorClient.from('super_users').update(patch).eq('id',id);
    if(error){showToast(/duplicate|unique/i.test(error.message||'')?'That name and PI are already listed.':(error.message||'Could not save.'));return;}
    await loadSuperUsers();showToast(msg);
  }
  if($('suAdd'))$('suAdd').onclick=async()=>{
    const name=$('suName').value.trim(),pi=$('suPi').value.trim();
    if(name.length<2||!pi){showToast('Enter both the name and the PI.');return;}
    const {error}=await operatorClient.from('super_users').insert({name,pi_initials:pi});
    if(error){showToast(/duplicate|unique/i.test(error.message||'')?'That name and PI are already listed.':(error.message||'Could not add.'));return;}
    $('suName').value='';$('suPi').value='';await loadSuperUsers();showToast(`${name} added as a Super User.`);
  };


  // Keep Tab inside an open dialog.
  document.addEventListener('keydown',e=>{if(e.key!=='Tab')return;const m=document.querySelector('.modal-overlay.show .modal-box');if(!m)return;const f=[...m.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled])')].filter(x=>x.offsetParent);if(!f.length)return;const a=document.activeElement;if(!m.contains(a)){e.preventDefault();f[0].focus();}else if(e.shiftKey&&a===f[0]){e.preventDefault();f[f.length-1].focus();}else if(!e.shiftKey&&a===f[f.length-1]){e.preventDefault();f[0].focus();}});
  // Operator: Mail (broadcast notifications to the mailing list through Gmail)
  let mailList=[];
  async function mailRequest(action,payload={}){
    const {data:{session}}=await operatorClient.auth.getSession();
    if(!session?.access_token){const e=new Error('Please sign in to the Operator Console.');e.status=401;throw e;}
    const response=await fetch(SUPABASE_URL+'/functions/v1/send-mail',{method:'POST',headers:{'Content-Type':'application/json',apikey:SUPABASE_PUBLISHABLE_KEY,Authorization:`Bearer ${session.access_token}`},body:JSON.stringify({action,...payload})});
    const result=await response.json().catch(()=>({}));
    if(response.status===404)throw new Error('The mail service is not deployed yet (send-mail function).');
    if(response.status===401){forceLogout('Operator access denied or expired. Please sign in again.');throw new Error('Unauthorized');}
    if(!response.ok)throw new Error(result.error||`Mail request failed (${response.status})`);
    return result;
  }
  function mailActive(){return mailList.filter(r=>r.active&&r.selected);}
  function mailShown(){
    const q=($('mailSearch')?.value||'').trim().toLowerCase(),d=$('mailDept')?.value||'';
    return mailList.filter(r=>(!d||r.department===d)&&(!q||[r.name,r.email,r.department].join(' ').toLowerCase().includes(q)));
  }
  function renderMailCounts(){
    const n=mailActive().length;
    $('mailTotal').textContent=mailList.length?`· ${n} ticked of ${mailList.length}`:'';
    $('mailCount').textContent=n?`Goes to ${n} ticked recipient${n===1?'':'s'}`:'No recipients ticked';
    $('mailSend').disabled=!n;
  }
  function renderMailDepts(){
    const sel=$('mailDept'),cur=sel.value,depts=[...new Set(mailList.map(r=>r.department).filter(Boolean))].sort();
    sel.innerHTML='<option value="">All departments</option>'+depts.map(d=>`<option value="${esc(d)}">${esc(d)}</option>`).join('');
    sel.value=depts.includes(cur)?cur:'';
  }
  function renderMailList(){
    const wrap=$('mailList'),rows=mailShown();
    wrap.innerHTML=mailList.length?(rows.length?`<div class="su-head mail-head"><span></span><span>Name</span><span>Email</span><span></span></div>`+rows.map(r=>`<div class="su-row mail-row${r.selected?'':' is-off'}" data-id="${esc(r.id)}"><label class="mail-tick"><input type="checkbox" class="mail-check"${r.selected?' checked':''} aria-label="Send to ${esc(r.name||r.email)}"></label><span class="mail-name">${esc(r.name||'—')}${r.department?`<small class="mail-dept">${esc(r.department)}</small>`:''}</span><span class="mail-email">${esc(r.email)}</span><div class="su-actions"><button type="button" class="btn btn-secondary mail-del">Remove</button></div></div>`).join(''):'<div class="empty-state">No one matches your search.</div>'):'<div class="empty-state">The mailing list is empty. Add people above, or import a list.</div>';
    wrap.querySelectorAll('.mail-row').forEach(row=>{
      const id=row.dataset.id,r=mailList.find(x=>x.id===id);
      row.querySelector('.mail-check').onchange=async e=>{const v=e.target.checked;const {error}=await operatorClient.from('mail_recipients').update({selected:v}).eq('id',id);if(error){e.target.checked=!v;showToast(error.message);return;}r.selected=v;row.classList.toggle('is-off',!v);renderMailCounts();};
      row.querySelector('.mail-del').onclick=async()=>{if(!confirm(`Remove ${r.email} from the mailing list?`))return;const {error}=await operatorClient.from('mail_recipients').delete().eq('id',id);if(error){showToast(error.message);return;}await loadMailList();showToast('Removed.');};
    });
    renderMailCounts();
  }
  async function setMailTicks(rows,v){
    const ids=rows.map(r=>r.id);if(!ids.length)return;
    for(let i=0;i<ids.length;i+=100){const {error}=await operatorClient.from('mail_recipients').update({selected:v}).in('id',ids.slice(i,i+100));if(error){showToast(error.message);return;}}
    rows.forEach(r=>{r.selected=v;});renderMailList();
  }
  async function loadMailList(){
    const all=[];
    for(let from=0;;from+=1000){
      const {data,error}=await operatorClient.from('mail_recipients').select('id,name,email,active,department,selected').order('name').range(from,from+999);
      if(error){$('mailList').innerHTML=`<div class="empty-state">${esc(/mail_recipients|department|selected/i.test(error.message||'')?'The mailing tables need a one-time update. Run supabase/mail_pi_list.sql in the Supabase SQL Editor.':(error.message||'Could not load the mailing list.'))}</div>`;mailList=[];renderMailCounts();return;}
      all.push(...(data||[]));if((data||[]).length<1000)break;
    }
    mailList=all;renderMailDepts();renderMailList();
  }
  async function loadMailHistory(){
    const wrap=$('mailHistory');
    const {data,error}=await operatorClient.from('mail_log').select('id,subject,recipients,failed,kind,sent_by_email,created_at').order('created_at',{ascending:false}).limit(15);
    if(error){wrap.innerHTML='<div class="empty-state">History appears here once the mailing tables are set up.</div>';return;}
    wrap.innerHTML=(data||[]).length?data.map(m=>`<div class="mail-hist"><div><b>${esc(m.subject)}</b>${m.kind==='test'?' <span class="mail-tag">Test</span>':''}<div class="mail-meta">${esc(new Date(m.created_at).toLocaleString('en-GB',{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}))} · ${esc(m.sent_by_email||'operator')}</div></div><div class="mail-meta">${m.recipients} sent${m.failed?` · <b class="mail-fail">${m.failed} failed</b>`:''}</div></div>`).join(''):'<div class="empty-state">Nothing sent yet.</div>';
  }
  async function loadMailStatus(){
    const box=$('mailStatus');
    try{
      const s=await mailRequest('status');
      box.className='mail-status '+(s.configured?'is-ok':'is-warn');
      box.innerHTML=s.configured?`Ready. Mail is sent from <b>${esc(s.from)}</b>.`:'Mail is <b>not set up yet</b>. The list and composer work, but sending needs the Gmail account connected (see <code>supabase/MAIL_SETUP.md</code>).';
    }catch(e){box.className='mail-status is-warn';box.innerHTML=esc(e.message||'Could not check mail setup.');}
  }
  function loadMail(){loadMailStatus();loadMailList();loadMailHistory();}
  function parseMailLines(text){
    const out=[],seen=new Set();
    for(const line of String(text||'').split(/\r?\n/)){
      const m=line.match(/[^\s@,;<>"']+@[^\s@,;<>"']+\.[^\s@,;<>"']+/);if(!m)continue;
      const email=m[0].toLowerCase();if(seen.has(email))continue;seen.add(email);
      const name=line.replace(m[0],'').replace(/[<>"';\t,]+/g,' ').replace(/\s+/g,' ').trim().slice(0,120);
      out.push({name,email});
    }
    return out;
  }
  async function addMailRecipients(rows){
    const have=new Set(mailList.map(r=>r.email.toLowerCase())),fresh=rows.filter(r=>!have.has(r.email));
    if(!fresh.length){showToast('Nothing new to add — those emails are already on the list.');return 0;}
    const {error}=await operatorClient.from('mail_recipients').insert(fresh);
    if(error){showToast(error.message||'Could not add.');return 0;}
    await loadMailList();return fresh.length;
  }
  if($('mailAdd'))$('mailAdd').onclick=async()=>{
    const email=$('mailEmail').value.trim().toLowerCase(),name=$('mailName').value.trim();
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){showToast('Enter a valid email address.');return;}
    const n=await addMailRecipients([{name,email}]);if(n){$('mailName').value='';$('mailEmail').value='';showToast(`${email} added.`);}
  };
  if($('mailImport'))$('mailImport').onclick=async()=>{
    const rows=parseMailLines($('mailBulk').value);
    if(!rows.length){showToast('No email addresses found in the pasted text.');return;}
    const n=await addMailRecipients(rows);if(n){$('mailBulk').value='';showToast(`${n} added${rows.length>n?`, ${rows.length-n} already on the list`:''}.`);}
  };
  async function sendMail(kind){
    const subject=$('mailSubject').value.trim(),body=$('mailBody').value.trim();
    if(!subject||!body){showToast('Enter a subject and a message.');return;}
    const n=mailActive().length;
    if(kind==='send'&&!confirm(`Send “${subject}” to ${n} recipient${n===1?'':'s'}? This cannot be undone.`))return;
    const btn=$(kind==='send'?'mailSend':'mailTest');btn.disabled=true;const label=btn.textContent;btn.textContent='Sending…';
    try{
      const r=await mailRequest(kind==='send'?'send':'test',{subject,body});
      showToast(kind==='send'?`Sent to ${r.sent} recipient${r.sent===1?'':'s'}${r.failed?` (${r.failed} failed)`:''}.`:'Test sent to your own email.');
      if(kind==='send'&&!r.failed){$('mailSubject').value='';$('mailBody').value='';}
      loadMailHistory();
    }catch(e){console.error(e);showToast(e.message||'Could not send.');}
    finally{btn.textContent=label;btn.disabled=false;renderMailCounts();}
  }
  if($('mailSend'))$('mailSend').onclick=()=>sendMail('send');
  ['mailSearch','mailDept'].forEach(id=>{if($(id))$(id).addEventListener(id==='mailSearch'?'input':'change',renderMailList);});
  if($('mailTickShown'))$('mailTickShown').onclick=()=>setMailTicks(mailShown(),true);
  if($('mailUntickShown'))$('mailUntickShown').onclick=()=>setMailTicks(mailShown(),false);
  if($('mailTickBooked'))$('mailTickBooked').onclick=async()=>{
    const {data,error}=await operatorClient.rpc('mail_tick_booked_pis');
    if(error){showToast(/mail_tick_booked_pis/i.test(error.message||'')?'Run supabase/mail_pi_list.sql first.':error.message);return;}
    await loadMailList();showToast(`${data} PI${data===1?'':'s'} with a booking ticked; everyone else unticked.`);
  };
  if($('mailTest'))$('mailTest').onclick=()=>sendMail('test');

  // Operator: system check bot (watchdog)
  const WD_ICON={ok:'\u2714',warn:'!',fail:'\u2716'};
  function renderWatchdog(checks,when,source,emailed){
    const wrap=$('wdList');if(!wrap)return;
    const bad=(checks||[]).filter(c=>c.status==='fail').length,warn=(checks||[]).filter(c=>c.status==='warn').length;
    const head=bad?`${bad} problem${bad===1?'':'s'} found`:warn?'Running, with something to look at':'Everything is running';
    wrap.innerHTML=`<div class="mail-hist"><div><b>${esc(head)}</b> <span class="mail-tag">${source==='manual'?'Manual':'Scheduled'}</span><div class="mail-meta">${esc(new Date(when).toLocaleString('en-GB',{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}))}${emailed?' · admin emailed':''}</div></div></div>`+(checks||[]).map(c=>`<div class="mail-hist"><div><b>${WD_ICON[c.status]||''} ${esc(c.label)}</b><div class="mail-meta">${esc(c.detail)}</div></div></div>`).join('');
  }
  async function loadWatchdog(){
    const wrap=$('wdList');if(!wrap)return;
    const {data,error}=await operatorClient.from('watchdog_log').select('ran_at,source,status,checks,emailed').order('ran_at',{ascending:false}).limit(1);
    if(error){wrap.innerHTML='<div class="empty-state">The check bot appears once it is set up (supabase/watchdog.sql).</div>';return;}
    if(!(data||[]).length){wrap.innerHTML='<div class="empty-state">No check has run yet.</div>';return;}
    renderWatchdog(data[0].checks,data[0].ran_at,data[0].source,data[0].emailed);
  }
  async function watchdogRun(){
    const out=$('wdOut'),btn=$('wdRun');if(!out||!btn)return;
    btn.disabled=true;out.textContent='Checking\u2026';
    try{
      const {data:{session}}=await operatorClient.auth.getSession();
      const response=await fetch(SUPABASE_URL+'/functions/v1/watchdog',{method:'POST',signal:AbortSignal.timeout(120000),headers:{'Content-Type':'application/json',apikey:SUPABASE_PUBLISHABLE_KEY,Authorization:`Bearer ${session.access_token}`},body:JSON.stringify({action:'run'})});
      if(response.status===404)throw new Error('The check bot is not deployed yet.');
      const result=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(result.error||`Check failed (${response.status})`);
      out.textContent='';renderWatchdog(result.checks,new Date().toISOString(),'manual',result.emailed);
    }catch(e){out.textContent=e.message;}
    finally{btn.disabled=false;}
  }
  if($('wdRun'))$('wdRun').onclick=watchdogRun;
  // Operator: self-repair log
  async function loadHealLog(){
    const wrap=$('healLog');if(!wrap)return;
    const {data,error}=await operatorClient.from('heal_log').select('ran_at,kind,detail').order('ran_at',{ascending:false}).limit(15);
    if(error){wrap.innerHTML='<div class="empty-state">The self-repair log appears once the self-repair setup is installed (supabase/self_heal.sql).</div>';return;}
    wrap.innerHTML=(data||[]).length?data.map(r=>`<div class="mail-hist"><div><b>${r.kind==='error'?'Could not repair':'Repaired'}</b> <span class="mail-tag">${esc(r.kind)}</span><div class="mail-meta">${esc(r.detail||'')}</div></div><div class="mail-meta">${esc(new Date(r.ran_at).toLocaleString('en-GB',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}))}</div></div>`).join(''):'<div class="empty-state">Nothing has needed repairing. All scheduled jobs are on track.</div>';
  }
  // Operator: weekly data backup
  async function loadDataBackup(){
    const wrap=$('dbLog');if(!wrap)return;
    const {data,error}=await operatorClient.from('data_backup_log').select('ran_at,source,status,tables,bytes,note').order('ran_at',{ascending:false}).limit(6);
    if(error){wrap.innerHTML='<div class="empty-state">History appears once the backup is set up (supabase/data_backup.sql).</div>';return;}
    wrap.innerHTML=(data||[]).length?data.map(r=>`<div class="mail-hist"><div><b>${r.status==='ok'?'Sent':'Failed'}</b> <span class="mail-tag">${r.source==='manual'?'Manual':'Scheduled'}</span><div class="mail-meta">${esc(new Date(r.ran_at).toLocaleString('en-GB',{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}))}${r.note?' \u00b7 '+esc(r.note):''}</div></div><div class="mail-meta">${r.status==='ok'?`${(r.tables&&r.tables.bookings)||0} bookings \u00b7 ${RET_MB(r.bytes)}`:''}</div></div>`).join(''):'<div class="empty-state">No backup has run yet.</div>';
  }
  if($('dbRun'))$('dbRun').onclick=async()=>{
    const btn=$('dbRun'),out=$('dbOut');btn.disabled=true;out.textContent='Backing up\u2026';
    try{
      const {data:{session}}=await operatorClient.auth.getSession();if(!session)throw new Error('Please sign in again.');
      const response=await fetch(SUPABASE_URL+'/functions/v1/data-backup',{method:'POST',signal:AbortSignal.timeout(120000),headers:{'Content-Type':'application/json',apikey:SUPABASE_PUBLISHABLE_KEY,Authorization:`Bearer ${session.access_token}`},body:JSON.stringify({action:'run'})});
      if(response.status===404)throw new Error('The backup service is not deployed yet.');
      const result=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(result.error||`Backup failed (${response.status})`);
      out.textContent='Backup emailed to the admin.';
    }catch(e){out.textContent=e.message;}
    finally{btn.disabled=false;loadDataBackup();}
  };
  // Operator: automatic clean-up of old forms (weekly, with an emailed backup first)
  async function retentionRequest(action){
    const {data:{session}}=await operatorClient.auth.getSession();if(!session)throw new Error('Please sign in again.');
    const response=await fetch(SUPABASE_URL+'/functions/v1/retention',{method:'POST',signal:AbortSignal.timeout(120000),headers:{'Content-Type':'application/json',apikey:SUPABASE_PUBLISHABLE_KEY,Authorization:`Bearer ${session.access_token}`},body:JSON.stringify({action})});
    if(response.status===404)throw new Error('The clean-up service is not deployed yet.');
    const result=await response.json().catch(()=>({}));
    if(!response.ok)throw new Error(result.error||`Clean-up request failed (${response.status})`);
    return result;
  }
  const RET_MB=n=>((n||0)/1048576).toFixed(1)+' MB';
  async function loadRetentionLog(){
    const wrap=$('retLog');if(!wrap)return;
    const {data,error}=await operatorClient.from('retention_log').select('ran_at,source,files_found,bytes_found,backup_mails,files_deleted,status,note').order('ran_at',{ascending:false}).limit(8);
    if(error){wrap.innerHTML='<div class="empty-state">History appears once the clean-up is set up (supabase/retention.sql).</div>';return;}
    const label={ok:'Done',nothing_to_do:'Nothing to delete',backup_failed:'Backup failed, nothing deleted',delete_failed:'Backup sent, delete failed'};
    wrap.innerHTML=(data||[]).length?data.map(r=>`<div class="mail-hist"><div><b>${esc(label[r.status]||r.status)}</b> <span class="mail-tag">${r.source==='manual'?'Manual':'Scheduled'}</span><div class="mail-meta">${esc(new Date(r.ran_at).toLocaleString('en-GB',{day:'2-digit',month:'short',year:'numeric',hour:'2-digit',minute:'2-digit'}))}${r.note?' · '+esc(r.note):''}</div></div><div class="mail-meta">${r.files_deleted} deleted · ${r.backup_mails} backup mail${r.backup_mails===1?'':'s'} · ${RET_MB(r.bytes_found)}</div></div>`).join(''):'<div class="empty-state">No clean-up has run yet.</div>';
  }
  let retPoll=null;
  function watchRetention(){
    clearInterval(retPoll);const started=Date.now();let idle=0,last=-1;
    const tick=async()=>{
      try{
        const r=await retentionRequest('preview');loadRetentionLog();
        $('retOut').textContent=r.found?`Running in the background: ${r.found} file${r.found===1?'':'s'} left (${RET_MB(r.bytes)}). You can leave this page.`:'Done: nothing is left to delete.';
        idle=r.found===last?idle+1:0;last=r.found;
        if(!r.found||idle>=8||Date.now()-started>20*60000){clearInterval(retPoll);if(r.found)$('retOut').textContent=`Paused with ${r.found} file${r.found===1?'':'s'} left; see the history below. The nightly run will continue.`;}
      }catch(e){clearInterval(retPoll);}
    };
    retPoll=setInterval(tick,8000);
  }
  async function retentionAction(kind){
    const out=$('retOut'),btn=$(kind==='run'?'retRun':'retPreview');
    if(kind==='run'&&!confirm('Email backups of the old forms to the admin, then delete them from storage? It runs in the background and cannot be undone.'))return;
    btn.disabled=true;const label=btn.textContent;btn.textContent=kind==='run'?'Starting…':'Checking…';
    try{
      const r=await retentionRequest(kind);
      if(kind==='preview'){out.textContent=r.found?`${r.found} file${r.found===1?'':'s'} due (${r.expired_forms} old user forms, ${r.orphan_uploads} unused uploads), ${RET_MB(r.bytes)}. Forms from before ${r.kept_from} are removed (each month's forms go on the 15th of the month after next).`:`Nothing is due for deletion. Forms from ${r.kept_from} onward are kept.`;}
      else{out.textContent=r.found?`Started: ${r.found} file${r.found===1?'':'s'} (${RET_MB(r.bytes)}) are being backed up by email and deleted in the background.`:'Nothing is due for deletion.';if(r.found)watchRetention();loadRetentionLog();}
    }catch(e){out.textContent=e.message||'Request failed.';}
    finally{btn.textContent=label;btn.disabled=false;}
  }
  if($('retPreview'))$('retPreview').onclick=()=>retentionAction('preview');
  if($('retRun'))$('retRun').onclick=()=>retentionAction('run');

  // Operator: PI directory
  let piAdminList=[],editingPiId=null;
  async function loadPiAdmin(){
    const wrap=document.getElementById('piDirectoryList');if(!wrap)return;
    try{
      const {pis}=await adminBookingRequest('pi-list');
      piAdminList=pis||[];
      const order=[...piAdminList].sort((a,b)=>(a.status==='new'?0:1)-(b.status==='new'?0:1)||a.name.localeCompare(b.name));
      wrap.innerHTML=order.length?order.map(pi=>`<div class="pi-row${pi.status==='new'?' is-new':''}"><div><b>${esc(pi.name)}</b>${pi.status==='new'?' <span class="pi-new">New</span>':''}<div class="pi-aliases">${pi.aliases.length?'Also: '+pi.aliases.map(esc).join(', '):''}</div></div><span class="pi-count">${pi.bookings} booking${pi.bookings===1?'':'s'}</span><button class="btn btn-secondary pi-edit" type="button" data-id="${esc(pi.id)}">${pi.status==='new'?'Review':'Edit'}</button></div>`).join(''):'<div class="empty-state">No PIs yet.</div>';
      wrap.querySelectorAll('.pi-edit').forEach(b=>b.onclick=()=>openPiModal(b.dataset.id));
    }catch(error){
      console.error('PI directory failed',error);
      wrap.innerHTML=`<div class="empty-state">${esc(error.message||'Could not load the PI directory.')}</div>`;
    }
  }
  function openPiModal(id=null){
    editingPiId=id;const pi=piAdminList.find(p=>p.id===id);
    document.getElementById('piModalTitle').textContent=pi?(pi.status==='new'?'Review new PI':'Edit PI'):'Add PI';
    document.getElementById('piNameEdit').value=pi?.name||'';
    document.getElementById('piAliasesEdit').value=(pi?.aliases||[]).join(', ');
    document.getElementById('piMergeField').hidden=!pi;
    document.getElementById('piMergeTarget').innerHTML=piAdminList.filter(p=>p.id!==id).map(p=>`<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
    document.getElementById('piModal').classList.add('show');
    document.getElementById('piNameEdit').focus();
  }
  async function afterPiChange(message){
    document.getElementById('piModal').classList.remove('show');
    await loadPiAdmin();
    refreshOperatorData().catch(error=>console.error(error));
    showToast(message);
  }
  document.getElementById('btnAddPi').onclick=()=>openPiModal();
  document.getElementById('piCancel').onclick=()=>document.getElementById('piModal').classList.remove('show');
  document.getElementById('piSave').onclick=async()=>{
    const name=document.getElementById('piNameEdit').value.trim();
    if(!name){showToast('Enter the PI name.');return;}
    const aliases=document.getElementById('piAliasesEdit').value.split(/[,\n]/).map(a=>a.trim()).filter(Boolean);
    try{await adminBookingRequest('pi-save',{id:editingPiId,name,aliases});await afterPiChange('PI saved.');}
    catch(error){console.error(error);showToast(error.message||'PI could not be saved.');}
  };
  document.getElementById('piMergeBtn').onclick=async()=>{
    const from=piAdminList.find(p=>p.id===editingPiId),to=piAdminList.find(p=>p.id===document.getElementById('piMergeTarget').value);
    if(!from||!to)return;
    if(!confirm(`Merge “${from.name}” into “${to.name}”? Its ${from.bookings} booking(s) and spellings move to ${to.name}.`))return;
    try{await adminBookingRequest('pi-merge',{from:from.id,to:to.id});await afterPiChange(`Merged into ${to.name}.`);}
    catch(error){console.error(error);showToast(error.message||'PIs could not be merged.');}
  };

  // Operator: holidays
  async function renderHolidayAdmin(){
    const wrap=document.getElementById('holidayList');if(!wrap)return;
    const today=iso(new Date()),upcoming=Object.entries(holidays).filter(([d])=>d>=today).sort();
    wrap.innerHTML=upcoming.length?upcoming.map(([d,name])=>`<div class="holiday-row"><span class="mono">${esc(new Date(d+'T00:00:00').toLocaleDateString('en-GB',{weekday:'short',day:'2-digit',month:'short',year:'numeric'}))}</span><span>${esc(name)}</span><button class="btn btn-secondary holiday-remove" type="button" data-date="${esc(d)}">Remove</button></div>`).join(''):'<div class="empty-state">No upcoming holidays loaded. Use “Check IISc now” or add them here.</div>';
    wrap.querySelectorAll('.holiday-remove').forEach(b=>b.onclick=()=>setHoliday(b.dataset.date,null,false));
    loadHolidaySync();
  }
  const SYNC_LABEL={ok:'Loaded',unchanged:'Loaded',not_published:'Not published yet',needs_review:'Needs your review',failed:'Check failed'};
  function renderHolidaySync(log){
    const box=document.getElementById('holidaySyncStatus');if(!box)return;
    const year=new Date().getFullYear(),rows=[year,year+1].map(y=>log.find(r=>r.year===y)||{year:y,status:'not_published',message:y===year?'Not checked yet.':`IISc has not published the ${y} list yet.`});
    const fmt=t=>t?new Date(t).toLocaleString('en-GB',{day:'2-digit',month:'short',hour:'2-digit',minute:'2-digit'}):'never';
    // From mid-December, a missing next-year list means January bookings are not holiday-protected.
    const late=new Date().getMonth()===11&&new Date().getDate()>=15;
    box.innerHTML=rows.map(r=>{
      const have=Object.keys(holidays).filter(d=>d.startsWith(r.year+'-')).length>=8;const warn=!have&&(r.status==='needs_review'||r.status==='failed'||(r.year===year&&r.status!=='ok')||(r.year===year+1&&late&&r.status!=='ok'));
      return `<div class="sync-row${warn?' is-warn':''}"><b>${r.year}</b> <span class="sync-badge sync-${esc(have&&r.status!=='ok'?'ok':r.status)}">${esc(have&&r.status!=='ok'?'Loaded':SYNC_LABEL[r.status]||r.status)}</span> <span class="sync-msg">${esc(have&&r.status!=='ok'?`${Object.keys(holidays).filter(d=>d.startsWith(r.year+'-')).length} holidays are loaded (added by hand or from an uploaded PDF).`:r.message)}${r.pdf_url?` <a href="${esc(r.pdf_url)}" target="_blank" rel="noopener">PDF</a>`:''}</span></div>`;
    }).join('')+`<div class="sync-when">Last checked ${esc(fmt(rows.map(r=>r.checked_at).filter(Boolean).sort().pop()))} · checks twice a day (07:00 and 19:00)</div>`;
  }
  async function loadHolidaySync(){
    try{const {log}=await adminBookingRequest('holiday-sync-status');renderHolidaySync(log||[]);}
    catch(error){const box=document.getElementById('holidaySyncStatus');if(box)box.textContent='Sync status unavailable: '+(error.message||error);}
  }
  document.getElementById('btnSyncHolidays').onclick=async(e)=>{
    const btn=e.currentTarget;btn.disabled=true;btn.textContent='Checking…';
    try{
      const {reports}=await adminBookingRequest('holiday-sync');
      await refreshOperatorData();renderHolidayAdmin();
      const bad=(reports||[]).find(r=>r.status==='needs_review'||r.status==='failed');
      showToast(bad?bad.message:(reports||[]).map(r=>r.message).join(' '));
    }catch(error){console.error(error);showToast(error.message||'IISc check failed.');}
    finally{btn.disabled=false;btn.textContent='Check IISc now';}
  };
  // Operator: upload a scanned holiday PDF, read it, review, then add the chosen dates
  let holidayReviewRows=[];
  function renderHolidayReview(res){
    const box=$('holidayReview');if(!box)return;
    const rows=[...(res.holidays||[]).map(r=>({...r,restricted:false})),...(res.restricted||[]).map(r=>({...r,restricted:true}))];
    holidayReviewRows=rows;
    if(!rows.length){box.hidden=false;box.innerHTML='<div class="empty-state">No holidays could be read from that PDF. Add them by hand below.</div>';return;}
    const dayName=d=>{try{return new Date(d+'T00:00:00').toLocaleDateString('en-GB',{weekday:'long'});}catch(e){return '';}};
    box.hidden=false;
    box.innerHTML=`<div class="op-hint"><b>Check these before adding.</b> Dates whose weekday does not match the PDF are marked and left unticked. Restricted holidays are unticked (students can still book those days). You can correct a date or name.</div>`+
      rows.map((r,i)=>{const have=!!holidays[r.date];const warn=!r.weekday_ok;
        return `<div class="holiday-review-row${warn?' is-warn':''}"><input type="checkbox" data-i="${i}" ${(!r.restricted&&!warn&&!have)?'checked':''} aria-label="Add ${esc(r.name)}"><input type="date" data-d="${i}" value="${esc(r.date)}"><input type="text" data-n="${i}" value="${esc(r.name)}" maxlength="120"><span class="holiday-review-tag">${have?'Already a holiday':r.restricted?'Restricted':warn?'Weekday mismatch ('+esc(r.weekday||'none')+' printed, '+esc(dayName(r.date))+')':esc(dayName(r.date))}</span></div>`;}).join('')+
      `<div class="holiday-review-actions"><button class="btn btn-primary" id="holidayReviewAdd" type="button">Add ticked holidays</button><button class="btn btn-secondary" id="holidayReviewCancel" type="button">Cancel</button></div>`;
    $('holidayReviewCancel').onclick=()=>{box.hidden=true;box.innerHTML='';};
    $('holidayReviewAdd').onclick=async(e)=>{
      const btn=e.currentTarget;const picks=[...box.querySelectorAll('input[type=checkbox]:checked')].map(c=>{const i=c.dataset.i;return {date:box.querySelector(`[data-d="${i}"]`).value,name:box.querySelector(`[data-n="${i}"]`).value.trim()};}).filter(p=>p.date&&p.name);
      if(!picks.length){showToast('Tick at least one holiday.');return;}
      btn.disabled=true;btn.textContent='Adding…';let done=0,kept=0;
      try{
        for(const p of picks){const r=await adminBookingRequest('holiday-set',{holiday_date:p.date,name:p.name,enabled:true});done++;kept+=r.existingBookings||0;}
        await refreshOperatorData();renderHolidayAdmin();box.hidden=true;box.innerHTML='';
        showToast(`${done} holiday${done===1?'':'s'} added.`+(kept?` ${kept} existing booking(s) fall on them and were kept; contact those users.`:''));
      }catch(error){console.error(error);showToast(error.message||'Holidays could not be saved.');btn.disabled=false;btn.textContent='Add ticked holidays';}
    };
  }
  async function readHolidayPdf(buffer){
    const msg=$('holidayUploadMsg');
    const res=await window.emHolidayOcr.read(buffer,m=>{msg.textContent=m;});
    msg.textContent=`Read ${(res.holidays||[]).length} holidays${res.year?' for '+res.year:''}. Please check them below.`;
    renderHolidayReview(res);
  }
  if($('btnUploadHolidayPdf')){
    const sel=$('holidayReadYear'),y=new Date().getFullYear();
    sel.innerHTML=[y,y+1].map(v=>`<option value="${v}"${v===y+(new Date().getMonth()>=9?1:0)?' selected':''}>${v}</option>`).join('');
    const busy=on=>{$('btnUploadHolidayPdf').disabled=on;$('btnReadIisc').disabled=on;};
    $('btnUploadHolidayPdf').onclick=()=>$('holidayPdfFile').click();
    $('holidayPdfFile').onchange=async(e)=>{
      const file=e.target.files[0];e.target.value='';if(!file)return;
      const msg=$('holidayUploadMsg');
      if(file.size>8*1024*1024){msg.textContent='Choose a PDF smaller than 8 MB.';return;}
      busy(true);
      try{await readHolidayPdf(await file.arrayBuffer());}
      catch(error){console.error(error);msg.textContent=error.message||'The PDF could not be read.';}
      finally{busy(false);}
    };
    $('btnReadIisc').onclick=async()=>{
      const msg=$('holidayUploadMsg');busy(true);msg.textContent='Downloading the list from the IISc site…';
      try{
        const r=await adminBookingRequest('holiday-fetch-pdf',{year:Number(sel.value)});
        const bin=atob(r.pdf_base64),buf=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)buf[i]=bin.charCodeAt(i);
        await readHolidayPdf(buf.buffer);
      }catch(error){console.error(error);msg.textContent=error.message||'The list could not be read.';}
      finally{busy(false);}
    };
  }
  async function setHoliday(date,name,enabled){
    if(!enabled&&!confirm(`Remove the holiday on ${date}? Students will be able to book that day, and the daily IISc check will not add it back.`))return;
    try{
      const result=await adminBookingRequest('holiday-set',{holiday_date:date,name,enabled});
      await refreshOperatorData();renderHolidayAdmin();
      showToast(enabled?(result.existingBookings?`Holiday added. ${result.existingBookings} existing booking(s) on that day were kept — contact those users.`:'Holiday added; bookings are blocked that day.'):'Holiday removed.');
    }catch(error){console.error(error);showToast(error.message||'Holiday could not be saved.');}
  }
  document.getElementById('btnAddHoliday').onclick=()=>{
    const date=document.getElementById('holidayDate').value,name=document.getElementById('holidayName').value.trim();
    if(!date||!name){showToast('Enter the holiday date and name.');return;}
    setHoliday(date,name,true).then(()=>{document.getElementById('holidayName').value='';});
  };

  // Operator controls
  document.getElementById('btnMaintenance').onclick=async()=>{
    const date=document.getElementById('opDate').value,slot=Number(document.getElementById('opSlot').value),instrumentId=document.getElementById('opInstrument').value;
    if(!remoteReady||!remoteUser){showToast('Booking service is not connected. Maintenance changes cannot be saved.');return;}
    const enabled=!Object.values(state).some(r=>r.status==='maintenance'&&r.date===date&&r.slot===slot);
    try{
      await adminBookingRequest('maintenance-set',{instrument_id:instrumentId,session_date:date,slot,enabled,created_by:remoteUser.id});
      await refreshOperatorData();
      showToast(enabled?'Slot marked for maintenance':'Maintenance block removed');
    }catch(error){
      console.error('Maintenance update failed',error);
      showToast(error.message||'Maintenance change could not be saved.');
    }
  };
  document.getElementById('opDate').value=iso(weekStart);
  document.getElementById('btnExport').onclick=()=>{const rows=[['Booking ID','Date','Slot','Instrument','User','PI','Phone','Email','Institution','Department','User Type','Specimen','Form','Created At']];Object.values(state).filter(r=>r.status==='booked').forEach(r=>rows.push([r.id,r.date,SLOT_LABELS[r.slot],instrumentName(r.instr),r.user,r.pi,r.phone,r.email,r.institution,r.department,r.userType==='external'?'External':r.userType==='iisc'?'IISc':'',r.specimen,r.form,r.createdAt]));const csv=rows.map(row=>row.map(v=>'"'+csvSafe(v).replaceAll('"','""')+'"').join(',')).join('\n');const blob=new Blob([csv],{type:'text/csv'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='EM_Facility_Bookings.csv';a.click();URL.revokeObjectURL(url);};
  // ---------------------------------------------------------------- start
  renderOptions();
  $('opLoginForm').addEventListener('submit',signIn);
  document.querySelectorAll('[data-logout]').forEach(b=>b.addEventListener('click',()=>forceLogout('You have signed out.')));
  document.querySelectorAll('[data-tab]').forEach(b=>b.addEventListener('click',()=>showTab(b.dataset.tab)));
  $('opConsole').querySelector('.nav').addEventListener('keydown',e=>{
    const i=TABS.indexOf(document.activeElement?.dataset?.tab);if(i<0)return;
    const next=e.key==='ArrowDown'||e.key==='ArrowRight'?i+1:e.key==='ArrowUp'||e.key==='ArrowLeft'?i-1:null;
    if(next===null)return;e.preventDefault();const t=TABS[(next+TABS.length)%TABS.length];$('tabbtn-'+t).focus();showTab(t);
  });
  window.addEventListener('hashchange',()=>{if(remoteReady)showTab(location.hash.slice(1),false);});
  $('userSearch').addEventListener('input',renderUsers);
  ['noticeMessage','noticeCategory'].forEach(id=>$(id).addEventListener('input',renderNoticePreview));
  $('noticePublish').addEventListener('click',publishNotice);
  $('pollAddOption').addEventListener('click',()=>addPollOptionInput());
  $('pollPublish').addEventListener('click',publishPoll);
  resetPollForm();
  renderNoticePreview();
  ['click','keydown','pointerdown'].forEach(ev=>document.addEventListener(ev,()=>{if(remoteReady)resetIdleTimer();},{passive:true}));
  document.addEventListener('keydown',e=>{if(e.key==='Escape')document.querySelectorAll('.modal-overlay.show').forEach(m=>m.classList.remove('show'));});
  document.querySelectorAll('.modal-overlay .modal-box').forEach(box=>{box.setAttribute('role','dialog');box.setAttribute('aria-modal','true');});
  (async()=>{
    if(!operatorClient){showLogin('The sign-in service did not load. Please reload the page.');return;}
    const {data:{session}}=await operatorClient.auth.getSession();
    if(!session){showLogin();return;}
    try{await adminBookingRequest('verify');await showConsole(session.user);}
    catch(error){console.error(error);showLogin(error.status===401?'Please sign in again.':'Could not reach the booking service.');}
  })();
})();
