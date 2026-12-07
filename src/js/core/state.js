/* core/state.js — 全局状态、常量与工具函数（拼接后共享同一作用域） */
const api = window.esdApi;
const LV = ['#00d9ff','#ffd23f','#ff9f40','#ff6273'];
const LVN = ['正常','一级','二级','三级'];
let config = null;
let collecting = false;
let devices = [];        // 最新快照数组
let selectedId = null;
let chartData = {};      // deviceId -> [{t,v,grade}]
const MAXPT = 60;
let lastBeep = {};       // deviceId -> ts
let chartHover=null;   // 悬停点：{x,y,index}，canvas 内部坐标

function $(s){return document.querySelector(s)}
function el(tag,cls,html){const e=document.createElement(tag);if(cls)e.className=cls;if(html!=null)e.innerHTML=html;return e}
function fmtVol(v){ if(v==null) return '--'; const n=v*1000; return (n>0?'+':'')+n.toFixed(1); }
function fmtVolV(v){ if(v==null) return '--'; return (v*1000).toFixed(1); }
function niceStep(raw){ if(!(raw>0))return 1; const e=Math.pow(10,Math.floor(Math.log10(raw))),n=raw/e; return (n<=1?1:n<=2?2:n<=5?5:10)*e; }
function hms(ts){ try{return new Date(ts).toTimeString().slice(0,8)}catch(e){return ''} }
function pathName(p){try{return p.split(/[\\/]/).pop()}catch(e){return p}}
function hint(msg,err){const h=$('#hint');h.textContent=msg;h.className='hintbar'+(err?' err':'');h.style.display='block';clearTimeout(h._t);h._t=setTimeout(()=>h.style.display='none',4000)}
