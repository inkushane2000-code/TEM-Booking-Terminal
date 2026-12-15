/* Reads a holiday-list PDF (scanned or not) in the browser: pdf.js draws each page, Tesseract OCR reads it. No account or key.
   window.emHolidayOcr.read(arrayBuffer, onProgress) -> { year, holidays:[{date,name,weekday,weekday_ok}], restricted:[...], text }
   Every row carries weekday_ok: the date really falls on the weekday printed in the PDF. The operator reviews before anything is saved. */
(function(){
  const LIBS={
    pdf:{src:'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.min.js',sri:'sha384-/1qUCSGwTur9vjf/z9lmu/eCUYbpOTgSjmpbMQZ1/CtX2v/WcAIKqRv+U1DUCG6e'},
    pdfWorker:'https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js',
    tess:{src:'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',sri:'sha384-GJqSu7vueQ9qN0E9yLPb3Wtpd7OrgK8KmYzC8T1IysG1bcvxvIO4qtYR/D3A991F'}
  };
  const loaded={};
  function loadScript(lib){
    if(loaded[lib.src])return loaded[lib.src];
    return loaded[lib.src]=new Promise((ok,no)=>{const s=document.createElement('script');s.src=lib.src;s.integrity=lib.sri;s.crossOrigin='anonymous';s.onload=ok;s.onerror=()=>no(new Error('Could not load the reading tools. Check the internet connection.'));document.head.appendChild(s);});
  }
  const MONTHS=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
  const WEEKDAYS=['sunday','monday','tuesday','wednesday','thursday','friday','saturday'];
  const digits=s=>s.replace(/[Oo]/g,'0').replace(/[lI|i!]/g,'1').replace(/S/g,'5');
  const MONTH_RE='(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
  // "1. Republic Day January 26 Tuesday" (table borders and stray marks are dropped first)
  const ENTRY=new RegExp('^(.*?[A-Za-z)].*?)\\s+'+MONTH_RE+'\\.?\\s*([0-9OoIl|iS!]{1,2})(?:st|nd|rd|th)?(?:\\s*,?\\s*(\\d{4}))?(?:\\s+([A-Za-z]+day))?\\b','i');
  function weekdayOf(iso){return WEEKDAYS[new Date(iso+'T00:00:00Z').getUTCDay()];}
  function parse(text,fallbackYear){
    const head=text.match(/HOLIDAYS\s+FOR\s+THE\s+YEAR\s+(20\d{2})/i)||text.match(/holidays\s+for\s+the\s+year\s+(20\d{2})/i);
    let docYear=head?Number(head[1]):0;
    if(!docYear){const c={};(text.match(/\b20\d{2}\b/g)||[]).forEach(y=>c[y]=(c[y]||0)+1);const best=Object.entries(c).sort((a,b)=>b[1]-a[1])[0];docYear=best?Number(best[0]):(fallbackYear||new Date().getFullYear());}
    const out={holidays:[],restricted:[]};let target='holidays';
    for(let raw of text.split(/\r?\n/)){
      let line=raw.replace(/[|_\[\]{}]/g,' ').replace(/\s+/g,' ').trim();if(!line)continue;
      if(/restricted/i.test(line)&&!ENTRY.test(line)){target='restricted';continue;}
      if(/^(Sl\.?\s*No|Holiday|Date|Day)\b/i.test(line)&&!ENTRY.test(line))continue;
      const m=line.match(ENTRY);if(!m)continue;
      const mi=MONTHS.indexOf(m[2].slice(0,3).toLowerCase());if(mi<0)continue;
      const day=Number(digits(m[3]));if(!day||day>31)continue;
      const year=m[4]?Number(m[4]):docYear;
      const iso=year+'-'+String(mi+1).padStart(2,'0')+'-'+String(day).padStart(2,'0');
      if(new Date(iso+'T00:00:00Z').toISOString().slice(0,10)!==iso)continue;
      let name=m[1].replace(/^\s*\d{1,2}\s*[.)]?\s+/,'').replace(/^[A-Za-z]{1,2}\.\s+/,'').replace(/^d-ul/,'Id-ul').replace(/\bld\b/g,'Id').replace(/\bld-/g,'Id-').replace(/\s+/g,' ').trim();
      if(!name||/^holiday$/i.test(name)||name.length<3)continue;
      const printed=m[5]&&WEEKDAYS.includes(m[5].toLowerCase())?m[5].toLowerCase():'';
      out[target].push({date:iso,name,weekday:printed?printed[0].toUpperCase()+printed.slice(1):'',weekday_ok:!!printed&&weekdayOf(iso)===printed});
    }
    // the same date twice in the declared list: keep the first, the operator sees the rest was dropped by the review step
    const seen=new Set();out.holidays=out.holidays.filter(h=>!seen.has(h.date)&&seen.add(h.date));
    return {year:docYear,...out};
  }
  // A scanned table's ruled lines confuse OCR, so: grey -> black/white -> erase long horizontal and vertical lines.
  function clean(canvas){
    const w=canvas.width,h=canvas.height,ctx=canvas.getContext('2d'),img=ctx.getImageData(0,0,w,h),d=img.data;
    const g=new Uint8Array(w*h);let sum=0;
    for(let i=0,j=0;i<d.length;i+=4,j++){const v=(d[i]*0.3+d[i+1]*0.59+d[i+2]*0.11)|0;g[j]=v;sum+=v;}
    const mean=sum/(w*h),thr=Math.min(200,mean*0.78);
    const dark=new Uint8Array(w*h);for(let j=0;j<g.length;j++)dark[j]=g[j]<thr?1:0;
    const wipe=new Uint8Array(w*h);
    const minH=Math.floor(w*0.12),minV=Math.floor(h*0.04),gap=4;
    for(let y=0;y<h;y++){let run=0,miss=0,start=0;for(let x=0;x<=w;x++){const on=x<w&&dark[y*w+x];if(on){if(!run)start=x;run=x-start+1;miss=0;}else if(run&&miss<gap&&x<w){miss++;run++;}else{if(run-miss>=minH)for(let k=start;k<start+run;k++)wipe[y*w+k]=1;run=0;miss=0;}}}
    for(let x=0;x<w;x++){let run=0,miss=0,start=0;for(let y=0;y<=h;y++){const on=y<h&&dark[y*w+x];if(on){if(!run)start=y;run=y-start+1;miss=0;}else if(run&&miss<gap&&y<h){miss++;run++;}else{if(run-miss>=minV)for(let k=start;k<start+run;k++)wipe[k*w+x]=1;run=0;miss=0;}}}
    // grow the erased lines by 1 px so their anti-aliased edges go too
    for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){const j=y*w+x;if(!wipe[j]&&dark[j]&&(wipe[j-1]||wipe[j+1]||wipe[j-w]||wipe[j+w]))wipe[j]=2;}
    for(let j=0,i=0;j<g.length;j++,i+=4){const v=(dark[j]&&!wipe[j])?0:255;d[i]=d[i+1]=d[i+2]=v;d[i+3]=255;}
    ctx.putImageData(img,0,0);return canvas;
  }
  async function read(buffer,onProgress){
    const say=m=>{try{onProgress&&onProgress(m);}catch(e){}};
    say('Loading the reading tools…');
    await Promise.all([loadScript(LIBS.pdf),loadScript(LIBS.tess)]);
    const pdfjs=window.pdfjsLib;
    if(!pdfjs.GlobalWorkerOptions.workerSrc||!pdfjs.GlobalWorkerOptions.workerSrc.startsWith('blob:')){
      const code=await (await fetch(LIBS.pdfWorker)).text();
      pdfjs.GlobalWorkerOptions.workerSrc=URL.createObjectURL(new Blob([code],{type:'text/javascript'}));
    }
    const pdf=await pdfjs.getDocument({data:new Uint8Array(buffer)}).promise;
    const pages=Math.min(pdf.numPages,6);
    say('Preparing the reader…');
    const worker=await Tesseract.createWorker('eng');
    await worker.setParameters({tessedit_pageseg_mode:'6',preserve_interword_spaces:'1'});
    let text='';
    try{
      for(let p=1;p<=pages;p++){
        say(`Reading page ${p} of ${pages}…`);
        const page=await pdf.getPage(p);
        const vp=page.getViewport({scale:2.5});
        const canvas=document.createElement('canvas');canvas.width=Math.floor(vp.width);canvas.height=Math.floor(vp.height);
        await page.render({canvasContext:canvas.getContext('2d'),viewport:vp}).promise;
        clean(canvas);
        const r=await worker.recognize(canvas);
        text+=r.data.text+'\n\n';
      }
    }finally{try{await worker.terminate();}catch(e){}}
    const res=parse(text);
    return {...res,text};
  }
  window.emHolidayOcr={read,parse,clean};
})();
