(function(){
  const SUPABASE_URL='https://feyaopefxbyhglbkqsch.supabase.co';
  const SUPABASE_PUBLISHABLE_KEY='sb_publishable_uUmsgX_dU7t2iZx8xAcv2Q_LmauaxOI';
  const supabaseClient=window.supabase?.createClient(SUPABASE_URL,SUPABASE_PUBLISHABLE_KEY);
  // Operators sign in with their own Supabase account on a separate client, so student (anonymous) sessions are untouched.
  // The session lives in sessionStorage and ends when the tab closes.
  const operatorClient=window.supabase?.createClient(SUPABASE_URL,SUPABASE_PUBLISHABLE_KEY,{auth:{storageKey:'em-operator-auth',storage:window.sessionStorage,autoRefreshToken:true,persistSession:true}});
  let remoteUser=null;
  let remoteReady=false;
  let remoteChannel=null;
  let remoteConnectionPromise=null;
  let remoteRetryTimer=null;
  let remoteRetryAttempt=0;
  const DAY_NAMES=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
  const SLOT_LABELS=['9:30 AM – 10:30 AM','10:30 AM – 11:30 AM','11:30 AM – 12:30 PM','2:00 PM – 3:00 PM','3:00 PM – 4:00 PM','4:00 PM – 5:00 PM'];
  const WEEK_LEN=5;
  const INSTRUMENTS=[
    {key:'TEM',name:'Talos L120C',sub:'Transmission Electron Microscope'},
    {key:'ULTRA',name:'Leica UC7 Ultra Microtome',sub:'Precision specimen preparation'},
    {key:'QUANTA',name:'Quanta 200 SEM',sub:'Scanning electron microscopy'},
    {key:'TEDPELLA',name:'Tedpella Glow Discharging Unit',sub:'Specimen preparation'},
    {key:'QUORUM',name:'Quorum Glow Discharging Unit',sub:'Specimen preparation'},
    {key:'GLASS',name:'Leica Glass Maker',sub:'Precision specimen preparation'},
    {key:'DRYER',name:'Leica Dryer',sub:'Precision specimen preparation'}
  ];
  const BOOKABLE_INSTRUMENTS=INSTRUMENTS.filter(instr=>instr.key==='TEM'||instr.key==='ULTRA');
  const DASHBOARD_INSTRUMENTS=BOOKABLE_INSTRUMENTS;
  const STORAGE_KEY='em_facility_bookings_v3';
  const PROFILE_KEY='em_facility_profile_v3';
  const DEMO_BOOKINGS=[];
  const state=JSON.parse(localStorage.getItem(STORAGE_KEY)||'{}');
  Object.assign(state, Object.fromEntries(DEMO_BOOKINGS.map(x=>[x.key,x])));

  function pad(n){return String(n).padStart(2,'0');}
  // Escape user-supplied text before it is placed in innerHTML (names, PI, specimen, IDs).
  function esc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
  function dateOnly(d){return new Date(d.getFullYear(),d.getMonth(),d.getDate());}
  function iso(d){return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}`;}
  function addDays(d,n){const x=new Date(d);x.setDate(x.getDate()+n);return dateOnly(x);}
  // The facility runs on India Standard Time; compute "today" and window instants in IST regardless of the browser's timezone.
  const IST_OFFSET=330*60000;
  function istToday(){const p=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date()).split('-').map(Number);return new Date(p[0],p[1]-1,p[2]);}
  function istInstant(d,h,m){return new Date(Date.UTC(d.getFullYear(),d.getMonth(),d.getDate(),h,m)-IST_OFFSET);}
  function mondayOfNextWeek(d=istToday()){const today=dateOnly(d);const day=today.getDay();const daysUntilNextMonday=day===1?7:(8-day)%7||7;return addDays(today,daysUntilNextMonday);}
  function upcomingMonday(d=istToday()){return addDays(mondayOfNextWeek(d),0);}
  function bookingWindow(){
    // Window: Friday 12:00 IST → Sunday 11:00 IST. Find the most recent Friday noon at or before now.
    const now=new Date(),DAY=864e5,today=istToday();
    let open=istInstant(addDays(today,-((today.getDay()+2)%7)),12,0);
    if(now<open) open=new Date(open.getTime()-7*DAY); // Friday morning: last window started a week ago
    let close=new Date(open.getTime()+47*36e5);
    if(now<=close) return {open,close,active:true};
    open=new Date(open.getTime()+7*DAY); close=new Date(close.getTime()+7*DAY);
    return {open,close,active:false};
  }
  function targetWeek(){return upcomingMonday();}
  function bookingCycleWeek(){
    const today=istToday(),day=today.getDay();
    return addDays(today,day===0?1:1-day);
  }
  let weekStart=targetWeek();
  let selectedDayIdx=0;
  let pendingBooking=null;

  function keyFor(instr,dateISO,slot){return instr+'|'+dateISO+'|'+slot;}
  function otherInstrument(k){return INSTRUMENTS.find(x=>x.key!==k)?.key||k;}
  function instrumentName(k){return INSTRUMENTS.find(x=>x.key===k)?.name||k;}
  let holidays={}; // ISO date -> holiday name (IISc list, from Supabase)
  // 4:00–5:00 PM: administrative break on Wed/Fri, external (non-IISc) users only on Mon/Tue. Enforced in the database too.
  const ADMIN_BREAK_SLOT=5,EXTERNAL_SLOT=5;
  const IISC_EMAIL=/(@|\.)iisc\.ac\.in\s*$/i;
  // Internal (IISc) vs external is derived from the institution, the same way the database does it
  // (public.is_iisc_institution). An iisc.ac.in email always counts as IISc.
  function isIiscInstitution(text){
    const t=String(text||'').toLowerCase().replace(/\./g,'').replace(/[^a-z]+/g,' ').trim();
    if(/(^| )(iisc|iiscb|iiscbangalore|iiscbengaluru|iiscblr)( |$)/.test(t))return true;
    return /(^| )indian institute of science( |$)/.test(t)&&!/indian institute of science education/.test(t);
  }
  function userTypeFor(institution,email){
    if(IISC_EMAIL.test(email||'')||isIiscInstitution(institution))return 'iisc';
    return String(institution||'').trim()?'external':'';
  }
  // A slot the person filling the form may book (external-only slots open up for external users).
  function bookableFor(rec,userType=userTypeFor(document.getElementById('fInstitution')?.value,document.getElementById('fEmail')?.value)){return rec.status==='available'||(rec.status==='external'&&userType==='external');}
  function effectiveStatus(instr,dateISO,slot){
    if(holidays[dateISO]&&state[keyFor(instr,dateISO,slot)]?.status!=='booked')return {status:'holiday',name:holidays[dateISO]};
    const maintenance=Object.values(state).find(r=>r.status==='maintenance'&&r.date===dateISO&&r.slot===slot);
    if(maintenance)return maintenance;
    const own=state[keyFor(instr,dateISO,slot)];
    if(own?.status==='booked') return own;
    if(slot===0)return {status:'reserved'};
    const date=new Date(dateISO+'T00:00:00');
    if((date.getDay()===3||date.getDay()===5)&&slot===ADMIN_BREAK_SLOT)return {status:'administrative'};
    if((date.getDay()===1||date.getDay()===2)&&slot===EXTERNAL_SLOT&&!INSTRUMENTS.some(x=>state[keyFor(x.key,dateISO,slot)]?.status==='booked'))return {status:'external'};
    const other=INSTRUMENTS.find(x=>x.key!==instr&&state[keyFor(x.key,dateISO,slot)]?.status==='booked');
    if(other) return {status:'restricted',by:other.key};
    return own||{status:'available'};
  }
  // Neutralise spreadsheet formulas (=, +, -, @) in exported text so Excel does not execute user-typed content.
  function csvSafe(v){const t=String(v??'');return /^[=+\-@\t\r]/.test(t)?"'"+t:t;}
  function save(){localStorage.setItem(STORAGE_KEY,JSON.stringify(state));}
  function profile(){return JSON.parse(localStorage.getItem(PROFILE_KEY)||'{}');}
  function saveProfile(p){localStorage.setItem(PROFILE_KEY,JSON.stringify(p));}
  function applyRemoteRows(rows){
    const remoteKeys=new Set(rows.map(r=>r.id));
    Object.keys(state).forEach(key=>{
      if(state[key].remoteId&&!remoteKeys.has(state[key].remoteId))delete state[key];
    });
    rows.forEach(r=>{state[keyFor(r.instrument_id,r.session_date,r.slot)]={status:'booked',id:r.booking_code||'Booked',user:r.user_name,pi:r.pi_name,phone:r.phone,email:r.email,institution:r.institution,department:r.department,userType:r.user_category,specimen:r.specimen,instr:r.instrument_id,date:r.session_date,slot:r.slot,form:r.form_path?.split('/').pop(),formPath:r.form_path,createdAt:r.created_at,remoteId:r.id};});
    save();
  }
  function applyRemoteMaintenance(rows){
    Object.keys(state).forEach(key=>{if(state[key].status==='maintenance')delete state[key];});
    rows.forEach(row=>{
      state[keyFor(row.instrument_id,row.session_date,row.slot)]={
        status:'maintenance',instr:row.instrument_id,date:row.session_date,slot:row.slot
      };
    });
    save();
  }
  // Public schedule rows carry no contact details; the session's own bookings
  // and (for an unlocked operator) the admin list fill in full rows by id.
  async function refreshRemoteBookings(){
    if(!supabaseClient||!remoteReady)return;
    const [slots,own,maintenance,holidayRows]=await Promise.all([
      supabaseClient.rpc('booked_slots'),
      supabaseClient.from('bookings').select('*').eq('status','confirmed'),
      supabaseClient.from('maintenance_slots').select('instrument_id,session_date,slot'),
      supabaseClient.from('holidays').select('holiday_date,name').gte('holiday_date',iso(addDays(new Date(),-14)))
    ]);
    // Holidays are optional until the table exists, so an older database keeps working.
    if(!holidayRows.error)holidays=Object.fromEntries((holidayRows.data||[]).map(h=>[h.holiday_date,h.name]));
    else console.warn('Holiday list unavailable',holidayRows.error);
    if(slots.error)throw slots.error;
    if(own.error)throw own.error;
    if(maintenance.error)throw maintenance.error;
    const byId=new Map();
    [...(slots.data||[]),...(own.data||[])].forEach(r=>byId.set(r.id,{...byId.get(r.id),...r}));
    if(sessionStorage.getItem('em_operator_unlocked')==='true'){
      try{
        const {bookings}=await adminBookingRequest('list');
        (bookings||[]).forEach(r=>byId.set(r.id,{...byId.get(r.id),...r}));
      }catch(error){
        console.error('Operator booking list failed',error);
      }
    }
    applyRemoteRows([...byId.values()]);
    applyRemoteMaintenance(maintenance.data||[]);
    refreshPiUsage();
    renderAll();
    renderBookings();
    renderOperator();
  }
  function subscribeToRemoteBookings(){
    remoteChannel=supabaseClient.channel('public-bookings')
      .on('postgres_changes',{event:'*',schema:'public',table:'bookings'},()=>refreshRemoteBookings().catch(error=>console.error('Booking refresh failed',error)))
      .on('postgres_changes',{event:'*',schema:'public',table:'maintenance_slots'},()=>refreshRemoteBookings().catch(error=>console.error('Maintenance refresh failed',error)))
      .subscribe();
  }
  async function initializeRemote(){
    if(!supabaseClient)throw new Error('Supabase client library did not load');
    const {data:{session},error:sessionError}=await supabaseClient.auth.getSession();
    if(sessionError)throw sessionError;
    if(session?.user)remoteUser=session.user;
    else{
      const {data,error}=await supabaseClient.auth.signInAnonymously();
      if(error)throw error;
      remoteUser=data.user;
    }
    remoteReady=true;
    await refreshRemoteBookings();
    if(remoteChannel)await supabaseClient.removeChannel(remoteChannel);
    subscribeToRemoteBookings();
  }
  function setBookingServiceStatus(message,state){
    const status=document.getElementById('bookingServiceStatus');
    status.textContent=message;
    status.className='booking-service-status'+(state==='connected'?' connected':state==='error'?' error':'');
    document.getElementById('bookingServiceRetry').hidden=state!=='error';
  }
  function scheduleRemoteRetry(error){
    remoteReady=false;
    remoteUser=null;
    console.error('Supabase connection failed; retrying automatically.',error);
    const statusCode=Number(error?.status);
    const anonymousSignInDisabled=error?.message==='Anonymous sign-ins are disabled';
    const missingBookingSchema=(error?.code==='PGRST205'&&/public\.bookings/.test(error?.message||''))||(error?.code==='PGRST202'&&/booked_slots/.test(error?.message||''));
    const setupError=anonymousSignInDisabled||missingBookingSchema||(statusCode>=400&&statusCode<500&&statusCode!==408&&statusCode!==429);
    const message=anonymousSignInDisabled
      ?'Enable Anonymous Sign-Ins in Supabase Dashboard → Authentication → Providers, then retry the connection.'
      :missingBookingSchema
        ?'The booking tables are missing. Run supabase/schema.sql in the Supabase SQL Editor, then retry the connection.'
      :setupError
        ?`Supabase setup error: ${error?.message||'check the project URL, key, and database schema.'} Fix the setting, then retry the connection.`
        :'Booking service is unavailable. Check that the Supabase project is active and reconnecting automatically.';
    setBookingServiceStatus(message,'error');
    renderStatus();
    if(setupError)return;
    if(remoteRetryTimer)return;
    const delay=Math.min(1000*2**remoteRetryAttempt,30000);
    remoteRetryAttempt=Math.min(remoteRetryAttempt+1,5);
    remoteRetryTimer=setTimeout(()=>{
      remoteRetryTimer=null;
      void connectRemote();
    },delay);
  }
  function connectRemote(){
    if(remoteConnectionPromise)return remoteConnectionPromise;
    setBookingServiceStatus('Connecting securely to the booking service…','connecting');
    remoteConnectionPromise=(async()=>{
      try{
        await initializeRemote();
        remoteRetryAttempt=0;
        if(remoteRetryTimer){clearTimeout(remoteRetryTimer);remoteRetryTimer=null;}
        setBookingServiceStatus('Booking service connected. Your booking will be saved securely.','connected');
        loadPiDirectory();lookupPi();
        if(document.getElementById('operatorView').style.display==='block'){loadPiAdmin();renderHolidayAdmin();}
        renderAll();
        renderOperator();
      }catch(error){
        scheduleRemoteRetry(error);
      }finally{
        remoteConnectionPromise=null;
      }
    })();
    return remoteConnectionPromise;
  }
  async function createRemoteBookings(f,file){
    if(!remoteReady||!remoteUser)throw new Error('Supabase session is not ready');
    const registrationId=crypto.randomUUID();
    const formPath=remoteUser.id+'/'+registrationId+'-'+file.name.replace(/[^a-zA-Z0-9._-]/g,'_');
    const upload=await supabaseClient.storage.from('signed-forms').upload(formPath,file,{upsert:false});
    if(upload.error)throw upload.error;
    const rows=f.slots.map(slot=>({
      id:crypto.randomUUID(),user_id:remoteUser.id,user_name:f.user,pi_name:f.pi,phone:f.phone,email:f.email,
      institution:f.institution,department:f.department||null,specimen:f.specimen,instrument_id:f.instr,session_date:f.date,
      slot,form_path:formPath
    }));
    const {data,error}=await supabaseClient.from('bookings').insert(rows).select('booking_code,created_at,id,slot');
    if(error){
      await supabaseClient.storage.from('signed-forms').remove([formPath]);
      throw error;
    }
    return data.map(row=>({id:row.booking_code,remoteId:row.id,slot:row.slot,formPath,createdAt:row.created_at}));
  }
  function fmtRange(){const end=addDays(weekStart,4);return `${weekStart.toLocaleDateString('en-GB',{day:'2-digit',month:'short'})} – ${end.toLocaleDateString('en-GB',{day:'2-digit',month:'short',year:'numeric'})}`;}
  function selectedDate(){return document.getElementById('fDate').value;}
  function getForm(){return {
    user:document.getElementById('fUserName').value.trim(),pi:document.getElementById('fPiName').value.trim(),
    phone:document.getElementById('fPhone').value.trim(),email:document.getElementById('fEmail').value.trim(),
    institution:document.getElementById('fInstitution').value.trim(),specimen:document.getElementById('fSpecimen').value.trim(),
    department:document.getElementById('fDepartment').value.trim(),
    userType:userTypeFor(document.getElementById('fInstitution').value,document.getElementById('fEmail').value.trim()),
    instr:document.getElementById('fInstrument').value,date:selectedDate(),slots:[...document.getElementById('fSlot').selectedOptions].map(option=>Number(option.value))
  };}
  function validForm(f){return f.user&&f.pi&&f.phone.replace(/\D/g,'').length>=10&&/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email)&&f.specimen&&!!f.institution;}
  function isBookingWindowOpen(){return bookingWindow().active;}
  function statusLabel(s){return {holiday:['IISc holiday','slot-holiday'],available:['Available','slot-available'],booked:['Booked','slot-booked'],mine:['My Booking','slot-mine'],maintenance:['Maintenance','slot-maintenance'],administrative:['Administrative Break','slot-administrative'],external:['External users only','slot-external'],restricted:['Unavailable','slot-restricted'],reserved:['Reserved','slot-reserved']}[s]||['Unavailable','slot-restricted'];}

  function renderWindow(){
    const b=bookingWindow(), el=document.getElementById('windowBanner');
    if(b.active){el.className='window-banner window-open';el.innerHTML='<b>Booking window is OPEN.</b> You can book the upcoming week now. Slots are first-come, first-served.';}
    else {
      const next=new Date(b.open); const text=next.toLocaleString('en-IN',{timeZone:'Asia/Kolkata',weekday:'long',day:'numeric',month:'short',hour:'numeric',minute:'2-digit'})+' IST';
      el.className='window-banner window-closed';el.innerHTML=`<b>Booking window is closed.</b> The next window opens <b>${text}</b>. You can view the upcoming week, but booking is disabled until Friday noon.`;
    }
    renderCountdown(b);
  }
  function renderCountdown(b){
    const wrap=document.getElementById('windowCountdown'); if(!wrap)return;
    const target=b.active?b.close:b.open, total=Math.max(0,target-new Date());
    const days=Math.floor(total/86400000), hours=Math.floor(total%86400000/3600000), minutes=Math.floor(total%3600000/60000), seconds=Math.floor(total%60000/1000);
    const parts=days>0?[[days,'Days'],[hours,'Hours'],[minutes,'Minutes']]:[[hours,'Hours'],[minutes,'Minutes'],[seconds,'Seconds']];
    wrap.setAttribute('aria-label',`${b.active?'Window closes':'Window opens'} in ${parts.map(([v,l])=>v+' '+l.toLowerCase()).join(' ')}`);
    wrap.innerHTML=parts.map(([v,l])=>`<div><b>${String(v).padStart(2,'0')}</b><span>${l}</span></div>`).join('');
  }
  function renderDayTabs(){const w=document.getElementById('dayTabs');w.innerHTML='';for(let i=0;i<WEEK_LEN;i++){const d=addDays(weekStart,i),t=document.createElement('button');t.type='button';t.className='day-tab'+(i===selectedDayIdx?' active':'');const hol=holidays[iso(d)];if(hol){t.classList.add('is-holiday');t.title='IISc holiday: '+hol;}t.innerHTML=`<div class="dname">${DAY_NAMES[d.getDay()]}</div><div class="dnum">${pad(d.getDate())}</div>${hol?'<div class="dhol">Holiday</div>':''}`;t.onclick=()=>{selectedDayIdx=i;const date=document.getElementById('fDate');if(date.value!==iso(d)){date.value=iso(d);[...document.getElementById('fSlot').options].forEach(o=>o.selected=false);}renderAll();};w.appendChild(t);}}
  function renderDateOptions(){const s=document.getElementById('fDate'),prev=s.value;s.innerHTML='';for(let i=0;i<WEEK_LEN;i++){const d=addDays(weekStart,i),o=document.createElement('option');o.value=iso(d);o.textContent=`${pad(d.getDate())}/${pad(d.getMonth()+1)}/${d.getFullYear()} (${d.toLocaleDateString('en-US',{weekday:'long'})})${holidays[iso(d)]?' — IISc holiday':''}`;s.appendChild(o);}const active=iso(addDays(weekStart,selectedDayIdx));s.value=[...s.options].some(o=>o.value===prev)?prev:active;}
  function renderSchedule(){
    const body=document.getElementById('schedBody');body.innerHTML='';const d=addDays(weekStart,selectedDayIdx),dISO=iso(d);
    const banner=document.getElementById('holidayBanner');if(banner){banner.hidden=!holidays[dISO];banner.innerHTML=holidays[dISO]?`<b>${esc(d.toLocaleDateString('en-GB',{weekday:'long',day:'numeric',month:'long'}))} is an IISc holiday — ${esc(holidays[dISO])}.</b> The facility is closed and slots can't be booked.`:'';}
    for(let slot=0;slot<SLOT_LABELS.length;slot++){const tr=document.createElement('tr'),time=document.createElement('td');time.className='timecol';time.textContent=SLOT_LABELS[slot].replace(' – ','–');tr.appendChild(time);
      DASHBOARD_INSTRUMENTS.forEach(instr=>{const td=document.createElement('td'),rec=effectiveStatus(instr.key,dISO,slot),[txt,cls]=statusLabel(rec.status),div=document.createElement('button');div.type='button';div.className='slot '+cls;
        const selectedSlots=getForm().slots,selected=document.getElementById('fInstrument').value===instr.key&&selectedDate()===dISO&&selectedSlots.includes(slot);if(selected)div.classList.add('slot-selected');
        if(rec.status==='booked')div.innerHTML='<div>Booked</div><div class="stime">'+esc(rec.user||'Reserved')+'</div>';
        else if(rec.status==='reserved')div.innerHTML='<div>Reserved for Super Users</div>';
        else if(rec.status==='restricted')div.innerHTML='<div>Unavailable</div><div class="stime">'+instrumentName(rec.by)+' booked</div>';
        else if(rec.status==='holiday')div.innerHTML='<div>IISc holiday</div><div class="stime">'+esc(rec.name)+'</div>';
        else if(rec.status==='maintenance')div.innerHTML='<div>Maintenance</div><div class="stime">Facility hold</div>';
        else if(rec.status==='administrative')div.innerHTML='<div>Administrative Break</div><div class="stime">Booking unavailable</div>';
        else if(rec.status==='external')div.innerHTML='<div>External users only</div><div class="stime">Non-IISc users</div>';
        else div.innerHTML='<div>'+(selected?'✓ Selected':txt)+'</div>';
        const canPick=bookableFor(rec)&&isBookingWindowOpen();
        const dayLabel=d.toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short'});
        div.setAttribute('aria-label',`${instr.name}, ${dayLabel}, ${SLOT_LABELS[slot]}: ${selected?'Selected':canPick?'Available':(rec.status==='available'?'Booking window closed':txt)}`);
        if(canPick)div.setAttribute('aria-pressed',selected?'true':'false');else div.setAttribute('aria-disabled','true');
        if(canPick)div.onclick=()=>{document.getElementById('fInstrument').value=instr.key;document.getElementById('fDate').value=dISO;const slotOption=document.getElementById('fSlot').options[slot];slotOption.selected=!slotOption.selected;renderAll();};
        td.appendChild(div);tr.appendChild(td);});body.appendChild(tr);}
  }
  // ---- PI directory and per-PI limits (enforced in the database; mirrored here for feedback) ----
  const PI_DAY_MAX=3,PI_WEEK_MAX=5;
  let piState={status:'empty',pi:null,candidates:[],usage:{}},piTimer=null,piSeq=0;
  function cleanDbError(message){return String(message||'').replace(/^[A-Z][A-Z_]+:\s*/,'');}
  async function loadPiDirectory(){
    if(!remoteReady)return;
    const {data,error}=await supabaseClient.from('pis').select('id,name').order('name');
    if(error){console.error('PI list failed',error);return;}
    document.getElementById('piOptions').innerHTML=(data||[]).map(pi=>`<option value="${esc(pi.name)}"></option>`).join('');
  }
  async function fetchPiUsage(piId){
    const {data,error}=await supabaseClient.rpc('pi_usage',{p_pi:piId,p_from:iso(weekStart),p_to:iso(addDays(weekStart,6))});
    if(error)throw error;
    return Object.fromEntries((data||[]).map(r=>[r.session_date,r.used]));
  }
  function schedulePiLookup(){clearTimeout(piTimer);piTimer=setTimeout(lookupPi,300);}
  async function lookupPi(){
    const name=document.getElementById('fPiName').value.trim(),seq=++piSeq;
    if(!name){piState={status:'empty',pi:null,candidates:[],usage:{}};renderPiMatch();renderStatus();return;}
    if(!remoteReady){piState={status:'offline',pi:null,candidates:[],usage:{}};renderPiMatch();renderStatus();return;}
    piState={...piState,status:'loading'};renderPiMatch();renderStatus();
    try{
      const {data,error}=await supabaseClient.rpc('resolve_pi',{p_name:name});
      if(error)throw error;
      if(seq!==piSeq)return;
      if(data.length===1){const usage=await fetchPiUsage(data[0].id);if(seq!==piSeq)return;piState={status:'match',pi:data[0],candidates:[],usage};}
      else if(data.length>1)piState={status:'ambiguous',pi:null,candidates:data,usage:{}};
      else piState={status:'new',pi:null,candidates:[],usage:{}};
    }catch(error){
      console.error('PI lookup failed',error);
      if(seq!==piSeq)return;
      piState={status:'error',pi:null,candidates:[],usage:{}};
    }
    renderPiMatch();renderStatus();
  }
  async function refreshPiUsage(){
    if(piState.status!=='match')return;
    try{piState={...piState,usage:await fetchPiUsage(piState.pi.id)};renderPiMatch();renderStatus();}catch(error){console.error('PI usage refresh failed',error);}
  }
  function piQuota(date){
    const usage=piState.usage||{},dayUsed=usage[date]||0,weekUsed=Object.values(usage).reduce((a,b)=>a+b,0);
    return {dayUsed,weekUsed,left:Math.max(0,Math.min(PI_DAY_MAX-dayUsed,PI_WEEK_MAX-weekUsed)),dayFull:dayUsed>=PI_DAY_MAX,weekFull:weekUsed>=PI_WEEK_MAX};
  }
  function renderPiMatch(){
    const el=document.getElementById('piMatch');if(!el)return;
    const st=piState.status;el.className='pi-match pi-'+st;
    if(st==='match'){
      const q=piQuota(selectedDate()),day=new Date(selectedDate()+'T00:00:00').toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short'});
      el.innerHTML=`<span class="pi-name">✓ ${esc(piState.pi.name)}</span>${piState.pi.status==='new'?' <span class="pi-new">new · pending facility review</span>':''}<span class="pi-usage"><b>${q.dayUsed}/${PI_DAY_MAX}</b> slots on ${esc(day)} · <b>${q.weekUsed}/${PI_WEEK_MAX}</b> this week</span>`;
    }else if(st==='new'){
      el.innerHTML='New PI — this name will be added to the facility’s PI list. Check the spelling, or pick your PI from the suggestions.';
    }else if(st==='ambiguous'){
      el.innerHTML='More than one PI matches. Choose yours: '+piState.candidates.map(c=>`<button type="button" class="pi-choice" data-name="${esc(c.name)}">${esc(c.name)}</button>`).join(' ');
      el.querySelectorAll('.pi-choice').forEach(b=>b.onclick=()=>{const input=document.getElementById('fPiName');input.value=b.dataset.name;input.dispatchEvent(new Event('input'));lookupPi();});
    }else if(st==='loading'){el.textContent='Checking PI…';}
    else if(st==='error'){el.textContent='Could not check the PI right now; limits will still be checked when you book.';}
    else el.textContent='';
  }
  function renderSlotChips(){
    const wrap=document.getElementById('slotChips'),select=document.getElementById('fSlot');if(!wrap)return;
    const f=getForm(),open=isBookingWindowOpen(),q=piState.status==='match'?piQuota(f.date):null,capped=q&&f.slots.length>=q.left;
    wrap.innerHTML=SLOT_LABELS.map((label,slot)=>{
      const rec=effectiveStatus(f.instr,f.date,slot),st=rec.status,can=bookableFor(rec,f.userType),on=select.options[slot]?.selected,ok=can&&open&&!(capped&&!on);
      const why=!open?'Booking window closed':st==='external'&&!can?'External (non-IISc) users only':!can?statusLabel(st)[0]:capped?'PI limit reached':'';
      return `<button type="button" class="slot-chip${on?' is-on':''}" data-slot="${slot}" aria-pressed="${on?'true':'false'}"${ok||on?'':' disabled'} title="${esc(why)}">${label.replace(' – ','–')}</button>`;
    }).join('');
    wrap.querySelectorAll('.slot-chip').forEach(chip=>chip.onclick=()=>{const o=select.options[Number(chip.dataset.slot)];o.selected=!o.selected;select.dispatchEvent(new Event('change'));});
  }
  function renderUserTypeHint(f){
    const el=document.getElementById('userTypeHint');if(!el)return;
    if(f.userType==='iisc')el.innerHTML=IISC_EMAIL.test(f.email)&&!isIiscInstitution(f.institution)?'<b>Internal (IISc) user</b> — your iisc.ac.in email marks you as IISc.':'<b>Internal (IISc) user.</b> Monday &amp; Tuesday 4:00–5:00 PM are reserved for external users.';
    else if(f.userType==='external')el.innerHTML='<b>External user</b> — you can also book Monday &amp; Tuesday 4:00–5:00 PM.';
    else el.innerHTML='IISc users are internal. Users from any other institution are external and can also book Monday &amp; Tuesday 4:00–5:00 PM.';
  }
  function renderMobileBar(f){
    const bar=document.getElementById('mobileBar');if(!bar)return;
    const n=f.slots.length;bar.hidden=!n;
    if(n)document.getElementById('mobileBarText').textContent=`${n} slot${n===1?'':'s'} · ${instrumentName(f.instr)} · ${new Date(f.date+'T00:00:00').toLocaleDateString('en-GB',{weekday:'short',day:'numeric',month:'short'})}`;
  }
  function renderStatus(){
    renderSlotChips();renderUserTypeHint(getForm());
    const f=getForm(),records=f.slots.map(slot=>effectiveStatus(f.instr,f.date,slot)),pill=document.getElementById('statusPill'),btn=document.getElementById('btnBook');
    let html=''; if(!isBookingWindowOpen()){pill.className='status-pill status-maintenance';html='Booking window closed';}
    else if(holidays[f.date]){pill.className='status-pill status-maintenance';html=`IISc holiday (${esc(holidays[f.date])}) — the facility is closed`;}
    else if(!f.slots.length){pill.className='status-pill status-maintenance';html='Select at least one time slot';}
    else if(!f.institution){pill.className='status-pill status-maintenance';html='Enter your institution';}
    else if(records.some(rec=>rec.status==='external'&&f.userType!=='external')){pill.className='status-pill status-maintenance';html='4:00–5:00 PM on Monday and Tuesday is for external (non-IISc) users only';}
    else if(piState.status==='ambiguous'){pill.className='status-pill status-maintenance';html='Choose your PI from the list';}
    else if(piState.status==='match'&&piQuota(f.date).dayUsed+f.slots.length>PI_DAY_MAX){const q=piQuota(f.date);pill.className='status-pill status-taken';html=q.dayFull?`${esc(piState.pi.name)} already has ${PI_DAY_MAX} slots on this day`:`${esc(piState.pi.name)} can book ${PI_DAY_MAX-q.dayUsed} more slot${PI_DAY_MAX-q.dayUsed===1?'':'s'} on this day`;}
    else if(piState.status==='match'&&piQuota(f.date).weekUsed+f.slots.length>PI_WEEK_MAX){const q=piQuota(f.date);pill.className='status-pill status-taken';html=q.weekFull?`${esc(piState.pi.name)} already has ${PI_WEEK_MAX} slots this week`:`${esc(piState.pi.name)} can book ${PI_WEEK_MAX-q.weekUsed} more slot${PI_WEEK_MAX-q.weekUsed===1?'':'s'} this week`;}
    else if(records.every(rec=>bookableFor(rec,f.userType))){pill.className='status-pill status-available';html=`${f.slots.length} slot${f.slots.length===1?'':'s'} available — one registration`;}
    else if(records.some(rec=>rec.status==='holiday')){pill.className='status-pill status-maintenance';html=`IISc holiday (${records.find(rec=>rec.status==='holiday').name}) — the facility is closed`;}
    else if(records.some(rec=>rec.status==='reserved')){pill.className='status-pill status-maintenance';html='9:30–10:30 AM is reserved for Super Users';}
    else if(records.some(rec=>rec.status==='restricted')){pill.className='status-pill status-taken';html='One or more selected slots are unavailable';}
    else if(records.some(rec=>rec.status==='maintenance'||rec.status==='administrative')){pill.className='status-pill status-maintenance';html='One or more selected slots are unavailable';}
    else {pill.className='status-pill status-taken';html='One or more selected slots are already booked';}
    pill.innerHTML='<span>'+html+'</span>';const piBlocked=piState.status==='ambiguous'||piState.status==='loading'||(piState.status==='match'&&f.slots.length>piQuota(f.date).left);
    renderPiMatch();
    renderMobileBar(f);
    btn.disabled=!remoteReady||!isBookingWindowOpen()||!validForm(f)||!f.slots.length||piBlocked||!records.every(rec=>bookableFor(rec,f.userType));
  }
  function renderIdentity(){const p=profile();['fUserName','fPiName','fPhone','fEmail','fDepartment','fInstitution','fSpecimen'].forEach(id=>{const el=document.getElementById(id);if(!el.value&&p[id])el.value=p[id];});const name=document.getElementById('fUserName').value.trim()||'Guest';document.getElementById('userNameChip').textContent=name;document.getElementById('userAvatar').textContent=(name.match(/\b\w/g)||['?']).slice(0,2).join('').toUpperCase();}
  function renderBookings(){
    const mine=Object.entries(state).filter(([k,r])=>r.status==='booked'&&r.email===document.getElementById('fEmail').value.trim()).map(([k,r])=>({k,r})).sort((a,b)=>a.r.date.localeCompare(b.r.date)||a.r.slot-b.r.slot);
    const wrap=document.getElementById('myBookingsList'); if(!mine.length){wrap.innerHTML='<div class="empty-state"><p>No bookings found for this email. Bookings you make on this browser will appear here.</p><button type="button" class="btn btn-primary empty-cta">Book a slot</button></div>';wrap.querySelector('.empty-cta').onclick=()=>switchView('dashboard');return;}
    wrap.innerHTML=mine.map(({k,r})=>`<div class="booking-card"><div><div class="booking-id mono">${esc(r.id)}</div><h3>${instrumentName(r.instr)}</h3><p>${new Date(r.date+'T00:00:00').toLocaleDateString('en-IN',{weekday:'long',day:'numeric',month:'long',year:'numeric'})} · ${SLOT_LABELS[r.slot]}</p><p><b>PI:</b> ${esc(r.pi)} · <b>Specimen:</b> ${esc(r.specimen)}</p></div><button class="btn btn-secondary cancel-btn" data-key="${esc(k)}">Cancel Booking</button></div>`).join('');
    wrap.querySelectorAll('.cancel-btn').forEach(b=>b.onclick=()=>cancelBooking(b.dataset.key));
  }
  const SLOT_STARTS=[[9,30],[10,30],[11,30],[14,0],[15,0],[16,0]];
  function slotStart(r){const [y,mo,da]=r.date.split('-').map(Number),[h,m]=SLOT_STARTS[r.slot]||[0,0];return new Date(Date.UTC(y,mo-1,da,h,m)-IST_OFFSET);}
  async function cancelBooking(k){
    const r=state[k];if(!r)return;
    if(slotStart(r)<=new Date()){showToast('This session has already started. Please contact the facility.');return;}
    if(!confirm(`Cancel booking ${r.id}?`))return;
    try{
      if(r.remoteId){
        if(!remoteReady)throw new Error('Booking service is not connected. Please try again in a moment.');
        const {data,error}=await supabaseClient.from('bookings').update({status:'cancelled',cancelled_at:new Date().toISOString()}).eq('id',r.remoteId).select('id');
        if(error)throw error;
        if(!data?.length)throw new Error('This booking was made from another browser, so it can’t be cancelled here. Please contact the facility.');
      }
      delete state[k];save();showToast('Booking cancelled; the slot is available again.');renderAll();renderBookings();renderOperator();
    }catch(error){
      console.error('Cancel failed',error);
      showToast(error.message||'Booking could not be cancelled. Please try again.');
    }
  }
  let editingOperatorBookingKey=null;
  function renderOperator(){const wrap=document.getElementById('operatorBookings');if(!wrap)return;const rows=Object.entries(state).filter(([,r])=>r.status==='booked').sort((a,b)=>a[1].date.localeCompare(b[1].date)||a[1].slot-b[1].slot);wrap.innerHTML=rows.length?rows.map(([key,r])=>`<div class="operator-row"><b>${esc(r.id)}</b><span>${esc(r.date)} · ${SLOT_LABELS[r.slot]}</span><span>${esc(instrumentName(r.instr))}</span><span>${esc(r.user)} / ${esc(r.pi)}${r.userType==='external'?` · <span class="ext-tag" title="${esc(r.institution||'')}">External</span>`:''}</span>${r.formPath&&r.formPath!=='operator-entry'?`<button class="btn btn-secondary operator-form-download" data-key="${esc(key)}">Download Form</button>`:'<span class="operator-form-missing">No uploaded form</span>'}<button class="btn btn-secondary operator-edit" data-key="${esc(key)}">Edit</button><button class="btn btn-secondary operator-delete" data-key="${esc(key)}">Delete</button></div>`).join(''):'<div class="empty-state">No bookings in this browser.</div>';wrap.querySelectorAll('.operator-form-download').forEach(b=>b.onclick=()=>downloadBookingForm(b.dataset.key));wrap.querySelectorAll('.operator-edit').forEach(b=>b.onclick=()=>openOperatorBooking(b.dataset.key));wrap.querySelectorAll('.operator-delete').forEach(b=>b.onclick=()=>deleteOperatorBooking(b.dataset.key));const bulkButton=document.getElementById('btnBulkExportForms');if(bulkButton){bulkButton.disabled=bookingWindow().active;bulkButton.title=bulkButton.disabled?'Available after the booking window closes Sunday at 11:00 AM':'';}}
  function openOperatorBooking(key=null){editingOperatorBookingKey=key;const r=key?state[key]:null;document.getElementById('operatorBookingTitle').textContent=r?'Edit Booking':'Add Booking';document.getElementById('opUser').value=r?.user||'';document.getElementById('opPi').value=r?.pi||'';document.getElementById('opEmail').value=r?.email||'';document.getElementById('opDateEdit').value=r?.date||iso(weekStart);document.getElementById('opSlotEdit').value=String(r?.slot??0);document.getElementById('opInstrumentEdit').value=r?.instr||'TEM';document.getElementById('operatorBookingModal').classList.add('show');}
  async function adminBookingRequest(action,booking){
    if(!operatorClient)throw new Error('Booking service is not available');
    const {data:{session}}=await operatorClient.auth.getSession();
    if(!session?.access_token){const error=new Error('Please sign in to the Operator Console.');error.status=401;throw error;}
    const response=await fetch(SUPABASE_URL+'/functions/v1/admin-booking',{
      method:'POST',
      headers:{
        'Content-Type':'application/json',
        apikey:SUPABASE_PUBLISHABLE_KEY,
        Authorization:`Bearer ${session.access_token}`
      },
      body:JSON.stringify({action,booking})
    });
    const result=await response.json().catch(()=>({}));
    if(response.status===401){
      sessionStorage.removeItem('em_operator_unlocked');
      operatorClient?.auth.signOut();
      const error=new Error('Operator access denied or expired. Please sign in again.');error.status=401;throw error;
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
      const {files}=await adminBookingRequest('bulk-download-forms',{start_date:iso(startDate),end_date:iso(endDate)});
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
  async function saveOperatorBooking(){const date=document.getElementById('opDateEdit').value,slot=Number(document.getElementById('opSlotEdit').value),instr=document.getElementById('opInstrumentEdit').value;if(!remoteUser){showToast('Remote session is not ready. Please reload and try again.');return;}if(!date||!document.getElementById('opUser').value.trim()||!document.getElementById('opPi').value.trim()||!document.getElementById('opEmail').value.trim()){showToast('Complete the booking details first.');return;}const key=keyFor(instr,date,slot),existing=state[key];if(existing?.status==='booked'&&key!==editingOperatorBookingKey){showToast('That instrument slot is already booked.');return;}const old=editingOperatorBookingKey?state[editingOperatorBookingKey]:null;const booking={id:old?.remoteId,user_id:remoteUser.id,instrument_id:instr,session_date:date,slot,user_name:document.getElementById('opUser').value.trim(),pi_name:document.getElementById('opPi').value.trim(),email:document.getElementById('opEmail').value.trim(),phone:old?.phone||'',institution:old?.institution||'',specimen:old?.specimen||'Operator booking'};try{const remote=await adminBookingRequest('upsert',booking);state[key]={status:'booked',id:remote.booking_code||old?.id||'Admin booking',remoteId:remote.id,user:booking.user_name,pi:booking.pi_name,email:booking.email,phone:booking.phone,institution:booking.institution,specimen:booking.specimen,instr,date,slot,form:'Operator entry',createdAt:remote.created_at||new Date().toISOString()};if(editingOperatorBookingKey&&editingOperatorBookingKey!==key)delete state[editingOperatorBookingKey];save();document.getElementById('operatorBookingModal').classList.remove('show');renderAll();renderBookings();renderOperator();showToast('Admin booking saved remotely.');}catch(error){console.error(error);showToast(cleanDbError(error.message)||'Remote booking could not be saved.');}}
  async function deleteOperatorBooking(key){const r=state[key];if(!r||!confirm(`Delete booking ${r.id}?`))return;try{if(r.remoteId)await adminBookingRequest('delete',{id:r.remoteId});delete state[key];save();renderAll();renderBookings();renderOperator();showToast('Booking deleted.');}catch(error){console.error(error);showToast('Remote booking could not be deleted.');}}
  function renderOptions(){
    const instrumentSelect=document.getElementById('fInstrument');
    const operatorInstrumentSelect=document.getElementById('opInstrument');
    [instrumentSelect,operatorInstrumentSelect,document.getElementById('opInstrumentEdit')].forEach((select,index)=>{
      const previous=[...select.selectedOptions].map(option=>option.value);
      const instruments=index===0?BOOKABLE_INSTRUMENTS:INSTRUMENTS;
      select.innerHTML=instruments.map(instr=>`<option value="${instr.key}">${instr.name}</option>`).join('');
      [...select.options].forEach(option=>{option.selected=previous.includes(option.value);});
    });
    ['fSlot','opSlot','opSlotEdit'].forEach(id=>{
      const select=document.getElementById(id),previous=[...select.selectedOptions].map(option=>option.value);
      select.innerHTML=SLOT_LABELS.map((label,index)=>`<option value="${index}">${label}</option>`).join('');
      [...select.options].forEach(option=>{option.selected=previous.includes(option.value);});
    });
  }
  function renderAll(){weekStart=targetWeek();document.getElementById('weekRange').textContent=fmtRange();renderOptions();renderWindow();renderDayTabs();renderDateOptions();renderSchedule();renderIdentity();renderStatus();}

  function showToast(msg){const t=document.getElementById('toast');document.getElementById('toastMsg').textContent=msg;t.classList.add('show');clearTimeout(t._timer);t._timer=setTimeout(()=>t.classList.remove('show'),3200);}
  function switchView(view){
    if(view==='operator'&&!ensureAdminAccess())return;
    const views=['dashboard','bookings','operator','instruments','forms','guidelines','support'];views.forEach(v=>{const el=document.getElementById(v+'View');if(el)el.style.display=v===view?'block':'none';});document.querySelectorAll('.nav-item').forEach(i=>{i.classList.remove('active');i.removeAttribute('aria-current');});const target=document.querySelector(`.nav-item[data-view="${view}"]`);if(target){target.classList.add('active');target.setAttribute('aria-current','page');}if(view==='bookings')renderBookings();if(view==='operator'){renderOperator();loadPiAdmin();renderHolidayAdmin();}window.scrollTo({top:0,behavior:'smooth'});
  }
  function ensureAdminAccess(){
    if(sessionStorage.getItem('em_operator_unlocked')==='true')return true;
    document.getElementById('adminLockModal').classList.add('show');
    document.getElementById('adminEmail').focus();
    return false;
  }
  // Operator sign-in: a Supabase account whose profile role is operator/admin. The admin-booking
  // function re-checks that role on every request; nothing secret lives in this file.
  async function unlockOperator(){
    const emailInput=document.getElementById('adminEmail'),input=document.getElementById('adminPassword'),button=document.getElementById('adminUnlock');
    const email=emailInput.value.trim(),password=input.value;
    if(!email){emailInput.focus();return;}
    if(!password){input.focus();return;}
    if(!operatorClient){showToast('Booking service is not available. Please reload the page.');return;}
    button.disabled=true;
    try{
      const {error}=await operatorClient.auth.signInWithPassword({email,password});
      if(error){const e=new Error('Incorrect email or password.');e.status=401;throw e;}
      await adminBookingRequest('verify');
      sessionStorage.setItem('em_operator_unlocked','true');
      input.value='';
      document.getElementById('adminLockModal').classList.remove('show');
      switchView('operator');
      refreshRemoteBookings().catch(error=>console.error('Operator booking refresh failed',error));
    }catch(error){
      input.value='';
      showToast(error.status===401?(error.message||'Incorrect email or password.'):(error.message||'Could not sign in.'));
      input.focus();
    }finally{
      button.disabled=false;
    }
  }

  // Profile persistence
  ['fUserName','fPiName','fPhone','fEmail','fDepartment','fInstitution','fSpecimen'].forEach(id=>document.getElementById(id).addEventListener('input',()=>{const f=getForm();saveProfile({fUserName:f.user,fPiName:f.pi,fPhone:f.phone,fEmail:f.email,fDepartment:f.department,fInstitution:f.institution,fSpecimen:f.specimen});renderStatus();renderSchedule();}));
  document.getElementById('fInstrument').addEventListener('change',()=>{renderStatus();renderSchedule();});
  document.getElementById('fSlot').addEventListener('change',()=>{renderStatus();renderSchedule();});
  document.getElementById('fPiName').addEventListener('input',schedulePiLookup);
  document.getElementById('fDate').addEventListener('change',()=>{const idx=Math.round((new Date(selectedDate()+'T00:00:00')-weekStart)/86400000);if(idx>=0&&idx<WEEK_LEN)selectedDayIdx=idx;[...document.getElementById('fSlot').options].forEach(o=>o.selected=false);renderAll();});

  document.getElementById('btnBook').onclick=async()=>{
    const f=getForm();if(!isBookingWindowOpen()){showToast('Booking is open from Friday noon to Sunday 11 AM.');return;}if(!validForm(f)||!f.slots.length){showToast('Please select at least one time slot and complete all required booking details.');return;}if(!fileInput.files?.length){pendingBooking=f;showAttachModal();return;}
    const records=f.slots.map(slot=>effectiveStatus(f.instr,f.date,slot));if(!records.every(rec=>bookableFor(rec,f.userType))){showToast('One or more selected slots were just taken. Please choose available slots.');renderAll();return;}
    const file=fileInput.files[0];
    const btn=document.getElementById('btnBook');btn.disabled=true;btn.classList.add('is-loading');btn.setAttribute('aria-busy','true');btn.textContent='Saving booking…';
    try{
      const remote=await createRemoteBookings(f,file),bookings=f.slots.map(slot=>{const result=remote.find(row=>row.slot===slot),id=result?.id||'EM-'+new Date().getFullYear()+'-'+Math.random().toString(36).slice(2,8).toUpperCase();state[keyFor(f.instr,f.date,slot)]={status:'booked',id,user:f.user,pi:f.pi,phone:f.phone,email:f.email,institution:f.institution,department:f.department,userType:f.userType,specimen:f.specimen,instr:f.instr,date:f.date,slot,form:file.name,formPath:result?.formPath,createdAt:result?.createdAt||new Date().toISOString(),remoteId:result?.remoteId};save();return {...f,id,slot};});resetAttachment();pendingBooking=null;renderAll();renderBookings();renderOperator();showConfirmation(bookings);refreshPiUsage();loadPiDirectory();
    }catch(error){
      console.error('Supabase booking failed',error);
      if(!navigator.onLine||error instanceof TypeError||Number(error?.status)>=500){
        scheduleRemoteRetry(error);
      }
      showToast(cleanDbError(error.message).replace(/^HOLIDAY:\s*/,'')||'Booking could not be saved. Please try again.');
      if(/^PI_/.test(error?.message||''))lookupPi();
    }
    finally{pendingBooking=null;btn.classList.remove('is-loading');btn.removeAttribute('aria-busy');btn.textContent='Confirm Booking';renderStatus();}
  };

  function showConfirmation(bookings){const first=bookings[0];document.getElementById('confirmText').innerHTML=`<b>${bookings.length} slot${bookings.length===1?'':'s'} confirmed</b><br>${instrumentName(first.instr)}<br>${new Date(first.date+'T00:00:00').toLocaleDateString('en-IN',{weekday:'long',day:'numeric',month:'long',year:'numeric'})}<br><br>${bookings.map(booking=>`${SLOT_LABELS[booking.slot]} — <span class="mono">${esc(booking.id)}</span>`).join('<br>')}<br><br><b>PI:</b> ${esc(first.pi)}<br><b>User:</b> ${esc(first.user)}`;document.getElementById('confirmModal').classList.add('show');}
  document.getElementById('confirmClose').onclick=()=>document.getElementById('confirmModal').classList.remove('show');

  // Keyboard access: div-based nav items and link cards behave as buttons (Tab, Enter, Space).
  document.querySelectorAll('.nav-item,.ql-item').forEach(el=>{
    el.setAttribute('role','button');el.tabIndex=0;
    el.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();el.click();}});
  });
  document.querySelector('.nav-item.active')?.setAttribute('aria-current','page');
  // Modals: dialog semantics and Esc to close.
  document.querySelectorAll('.modal-overlay .modal-box').forEach(box=>{box.setAttribute('role','dialog');box.setAttribute('aria-modal','true');const h=box.querySelector('h3');if(h){h.id=h.id||'dlg-'+Math.random().toString(36).slice(2,8);box.setAttribute('aria-labelledby',h.id);}});
  document.addEventListener('keydown',e=>{if(e.key!=='Escape')return;document.querySelectorAll('.modal-overlay.show').forEach(m=>m.classList.remove('show'));pendingBooking=null;});
  document.querySelectorAll('.nav-item').forEach(i=>i.addEventListener('click',()=>{const v=i.dataset.view;if(v)switchView(v);}));
  document.querySelectorAll('[data-go]').forEach(el=>el.addEventListener('click',()=>switchView(el.dataset.go)));
  document.getElementById('adminUnlock').onclick=unlockOperator;
  document.getElementById('adminCancel').onclick=()=>document.getElementById('adminLockModal').classList.remove('show');
  document.getElementById('adminPassword').onkeydown=e=>{if(e.key==='Enter')unlockOperator();};
  document.getElementById('adminEmail').onkeydown=e=>{if(e.key==='Enter')unlockOperator();};
  document.getElementById('btnAddOperatorBooking').onclick=()=>openOperatorBooking();
  document.getElementById('btnBulkExportForms').onclick=downloadBookingFormsZip;
  document.getElementById('operatorBookingSave').onclick=saveOperatorBooking;
  document.getElementById('operatorBookingCancel').onclick=()=>document.getElementById('operatorBookingModal').classList.remove('show');
  document.getElementById('mobileBarGo').onclick=()=>document.querySelector('.book-panel').scrollIntoView({behavior:'smooth',block:'start'});
  document.getElementById('qlUserForms').onclick=()=>switchView('forms');
  document.getElementById('linkToForms').onclick=e=>{e.preventDefault();switchView('forms');};

  // User forms — existing facility PDFs are retained in this file.
  const FORM_PDF_BASE64 = {
    internal: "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",
    external: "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"
  };
  const FORM_FILENAMES={internal:'EM_Facility_Internal_User_Form.pdf',external:'EM_Facility_External_User_Form.pdf'};
  function base64ToBlob(base64,mime){const bytes=atob(base64),arr=new Uint8Array(bytes.length);for(let i=0;i<bytes.length;i++)arr[i]=bytes.charCodeAt(i);return new Blob([arr],{type:mime});}
  document.querySelectorAll('.form-download').forEach(btn=>btn.onclick=()=>{const kind=btn.dataset.form,blob=base64ToBlob(FORM_PDF_BASE64[kind],'application/pdf'),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=FORM_FILENAMES[kind];a.click();URL.revokeObjectURL(url);showToast((kind==='internal'?'Internal':'External')+' User Form downloaded');});

  const fileDrop=document.getElementById('fileDrop'),fileInput=document.getElementById('fUserForm');
  fileInput.onchange=()=>{const has=fileInput.files?.length>0;document.getElementById('fileDropLabel').textContent=has?fileInput.files[0].name:'Choose signed Internal / External user form';fileDrop.classList.toggle('has-file',has);if(has&&pendingBooking){pendingBooking=null;document.getElementById('confirmModal').classList.remove('show');document.getElementById('btnBook').click();}};
  function resetAttachment(){fileInput.value='';document.getElementById('fileDropLabel').textContent='Choose signed Internal / External user form';fileDrop.classList.remove('has-file');}

  const attachModal=document.getElementById('attachModal');
  function showAttachModal(){attachModal.classList.add('show');}
  function hideAttachModal(){attachModal.classList.remove('show');}
  document.getElementById('modalOk').onclick=()=>{hideAttachModal();fileInput.click();};
  document.getElementById('modalGoForms').onclick=()=>{hideAttachModal();pendingBooking=null;switchView('forms');};
  attachModal.onclick=e=>{if(e.target===attachModal){hideAttachModal();pendingBooking=null;}};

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
    await loadPiAdmin();loadPiDirectory();lookupPi();
    refreshRemoteBookings().catch(error=>console.error(error));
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
      const warn=r.status==='needs_review'||r.status==='failed'||(r.year===year&&r.status!=='ok')||(r.year===year+1&&late&&r.status!=='ok');
      return `<div class="sync-row${warn?' is-warn':''}"><b>${r.year}</b> <span class="sync-badge sync-${esc(r.status)}">${esc(SYNC_LABEL[r.status]||r.status)}</span> <span class="sync-msg">${esc(r.message)}${r.pdf_url?` <a href="${esc(r.pdf_url)}" target="_blank" rel="noopener">PDF</a>`:''}</span></div>`;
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
      await refreshRemoteBookings();renderHolidayAdmin();
      const bad=(reports||[]).find(r=>r.status==='needs_review'||r.status==='failed');
      showToast(bad?bad.message:(reports||[]).map(r=>r.message).join(' '));
    }catch(error){console.error(error);showToast(error.message||'IISc check failed.');}
    finally{btn.disabled=false;btn.textContent='Check IISc now';}
  };
  async function setHoliday(date,name,enabled){
    if(!enabled&&!confirm(`Remove the holiday on ${date}? Students will be able to book that day, and the daily IISc check will not add it back.`))return;
    try{
      const result=await adminBookingRequest('holiday-set',{holiday_date:date,name,enabled});
      await refreshRemoteBookings();renderHolidayAdmin();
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
      await refreshRemoteBookings();
      showToast(enabled?'Slot marked for maintenance':'Maintenance block removed');
    }catch(error){
      console.error('Maintenance update failed',error);
      showToast(error.message||'Maintenance change could not be saved.');
    }
  };
  document.getElementById('opDate').value=iso(weekStart);
  document.getElementById('btnExport').onclick=()=>{const rows=[['Booking ID','Date','Slot','Instrument','User','PI','Phone','Email','Institution','Department','User Type','Specimen','Form','Created At']];Object.values(state).filter(r=>r.status==='booked').forEach(r=>rows.push([r.id,r.date,SLOT_LABELS[r.slot],instrumentName(r.instr),r.user,r.pi,r.phone,r.email,r.institution,r.department,r.userType==='external'?'External':r.userType==='iisc'?'IISc':'',r.specimen,r.form,r.createdAt]));const csv=rows.map(row=>row.map(v=>'"'+csvSafe(v).replaceAll('"','""')+'"').join(',')).join('\n');const blob=new Blob([csv],{type:'text/csv'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='EM_Facility_Bookings.csv';a.click();URL.revokeObjectURL(url);};

  document.getElementById('bookingServiceRetry').onclick=()=>{
    remoteRetryAttempt=0;
    if(remoteRetryTimer){clearTimeout(remoteRetryTimer);remoteRetryTimer=null;}
    void connectRemote();
  };
  renderAll();renderOperator();setInterval(()=>{const window=bookingWindow();renderCountdown(window);const bulkButton=document.getElementById('btnBulkExportForms');if(bulkButton)bulkButton.disabled=window.active;},1000);
  void connectRemote();
  window.addEventListener('online',()=>{
    remoteRetryAttempt=0;
    if(remoteRetryTimer){clearTimeout(remoteRetryTimer);remoteRetryTimer=null;}
    void connectRemote();
  });
  window.addEventListener('offline',()=>{
    remoteReady=false;
    remoteUser=null;
    setBookingServiceStatus('Internet connection lost. Booking will resume automatically when you are back online.','error');
    renderStatus();
    if(remoteRetryTimer){clearTimeout(remoteRetryTimer);remoteRetryTimer=null;}
  });
  setInterval(()=>{
    if(remoteReady)refreshRemoteBookings().catch(scheduleRemoteRetry);
  },15000);
})();
