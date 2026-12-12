/* Shared visual effects for the booking site and the operator console (decorative only). */
(function(){
  'use strict';
  var reduce=matchMedia('(prefers-reduced-motion: reduce)').matches;
  var $=function(s,r){return (r||document).querySelector(s);};

  /* Loading splash: removed once the page has loaded (CSS also hides it on its own as a fallback). */
  function dropSplash(){var s=document.getElementById('splash');if(!s)return;s.classList.add('out');setTimeout(function(){s.remove();},500);}
  if(document.readyState==='complete')setTimeout(dropSplash,200);else addEventListener('load',function(){setTimeout(dropSplash,300);});

  /* Cursor-following light on cards. */
  var SEL='.instrument-card,.support-card,.guideline-card,.form-card,.ql-item,.dash-stat,.poll-card';
  function arm(el){
    if(el._spot)return;el._spot=1;
    if(getComputedStyle(el).position==='static')el.style.position='relative';
    var s=document.createElement('span');s.className='spot';s.setAttribute('aria-hidden','true');el.appendChild(s);
  }
  var armQueued=false;
  function armAll(){armQueued=false;document.querySelectorAll(SEL).forEach(arm);}
  function queueArm(){if(!armQueued){armQueued=true;requestAnimationFrame(armAll);}}
  armAll();
  new MutationObserver(queueArm).observe(document.body,{childList:true,subtree:true});
  document.addEventListener('pointermove',function(e){
    var c=e.target.closest&&e.target.closest(SEL);if(!c)return;
    var r=c.getBoundingClientRect();c.style.setProperty('--mx',(e.clientX-r.left)+'px');c.style.setProperty('--my',(e.clientY-r.top)+'px');
  },{passive:true});

  /* Buttons: a soft light spreads from the point you press. */
  document.addEventListener('pointerdown',function(e){
    if(reduce)return;
    var b=e.target.closest&&e.target.closest('.btn,.week-btn,.link-btn');if(!b||b.disabled)return;
    var r=b.getBoundingClientRect(),d=Math.max(r.width,r.height)*2.2,s=document.createElement('span');
    s.className='btn-ripple';s.setAttribute('aria-hidden','true');
    s.style.cssText='width:'+d+'px;height:'+d+'px;left:'+(e.clientX-r.left-d/2)+'px;top:'+(e.clientY-r.top-d/2)+'px';
    b.appendChild(s);s.addEventListener('animationend',function(){s.remove();});
  });

  /* Numbers count up once, the first time the dashboard stats appear. */
  function countUp(el){
    var to=parseInt(el.textContent,10);if(!isFinite(to)||to<1||reduce)return;
    var t0=performance.now(),dur=900;
    (function step(t){var p=Math.min(1,(t-t0)/dur),e=1-Math.pow(1-p,3);el.textContent=Math.round(to*e);if(p<1)requestAnimationFrame(step);}(t0));
  }
  var stats=document.getElementById('dashStats');
  if(stats){
    var mo=new MutationObserver(function(){
      var nums=stats.querySelectorAll('.dash-stat b');
      if(nums.length){mo.disconnect();nums.forEach(countUp);}
    });
    mo.observe(stats,{childList:true});
  }

  /* Header photos drift slowly as the page scrolls. */
  if(!reduce){
    var ticking=false;
    addEventListener('scroll',function(){
      if(ticking)return;ticking=true;
      requestAnimationFrame(function(){document.documentElement.style.setProperty('--py',Math.min(60,scrollY*0.12)+'px');ticking=false;});
    },{passive:true});
  }

  /* Booking confirmed: a short burst of dots and rings from the tick. */
  function celebrate(){
    if(reduce)return;
    var src=$('#confirmModal .modal-icon');if(!src)return;
    var r=src.getBoundingClientRect(),cx=r.left+r.width/2,cy=r.top+r.height/2,box=document.createElement('div');
    box.className='confetti';box.setAttribute('aria-hidden','true');
    var cols=['#5b8cff','#9bb8ff','#ffffff','#5fe0a3','#ffd36b'];
    for(var i=0;i<30;i++){
      var p=document.createElement('i'),a=Math.random()*Math.PI*2,dist=70+Math.random()*120;
      p.style.cssText='left:'+cx+'px;top:'+cy+'px;--dx:'+Math.cos(a)*dist+'px;--dy:'+(Math.sin(a)*dist-30)+'px;--r:'+(Math.random()*540-270)+'deg;background:'+cols[i%cols.length]+';animation-delay:'+(Math.random()*.12)+'s';
      if(i%4===0)p.className='ring';
      box.appendChild(p);
    }
    for(var j=0;j<2;j++){var w=document.createElement('b');w.style.cssText='left:'+cx+'px;top:'+cy+'px;animation-delay:'+(j*.25)+'s';box.appendChild(w);}
    document.body.appendChild(box);setTimeout(function(){box.remove();},1700);
  }
  window.emFx={celebrate:celebrate};

  /* Hero photo: labelled hotspots (public site only). */
  var art=$('.hero-art');
  if(art){
    [['Electron column','48%','10%'],['Viewing port','53%','48%'],['Control screen','45%','60%']].forEach(function(h){
      var s=document.createElement('span');s.className='hotspot';s.style.left=h[1];s.style.top=h[2];s.tabIndex=0;
      s.innerHTML='<i></i><em>'+h[0]+'</em>';art.appendChild(s);
    });
  }
})();
