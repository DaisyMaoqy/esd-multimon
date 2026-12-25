/* features/chart.js — 趋势曲线：XY 轴自适应 + 悬停提示 + canvas 尺寸同步 */

/* 趋势曲线：XY 轴随数据自适应（仿 esd-desktop 的 yAxis.scale:true）
   整张图统一在 CSS 像素坐标系绘制：canvas 缓冲区是物理像素，先按 DPR 缩放，
   字号/线宽/内距都用 CSS 值，跨显示比例观感一致。 */
function drawChart(){
  if(!config) return;   // 配置尚未从主进程加载完成，等待 fitChart/数据到达后再画
  const cv=$('#chart'),ctx=cv.getContext('2d');
  const k=window.devicePixelRatio||1;
  const W=cv.width/k, H=cv.height/k;
  ctx.setTransform(1,0,0,1,0,0);ctx.clearRect(0,0,cv.width,cv.height);
  ctx.save();ctx.scale(k,k);
  const arr=chartData[selectedId]||[];
  const dev=devices.find(x=>x.deviceId===selectedId)||{};
  const lv=dev.levels||config.globalLevels;
  const padL=52,padR=16,padT=16,padB=26;
  const plotW=W-padL-padR, plotH=H-padT-padB, x0=padL, y0=padT;
  $('#cRange').textContent='量程 自适应';

  if(!selectedId||!arr.length){
    ctx.fillStyle='#5f7691';ctx.font='13px sans-serif';ctx.fillText('暂无数据',W/2-30,H/2);
    ctx.restore();
    return;
  }

  // ---- Y 轴：按当前点位数据 min/max 自适应，留 15% 余量 ----
  const vals=arr.map(p=>p.v*1000).filter(Number.isFinite);
  let vmin=vals.length?Math.min(...vals):0, vmax=vals.length?Math.max(...vals):1;
  let span=vmax-vmin;
  if(span<1){const mid=(vmax+vmin)/2;vmin=mid-0.5;vmax=mid+0.5;span=1} // 恒定值给最小跨度，避免除零
  const margin=span*0.15;vmin-=margin;vmax+=margin;
  const yof=v=>y0+(vmax-v)/(vmax-vmin)*plotH;

  // Y 轴刻度（取整齐步长）
  const step=niceStep((vmax-vmin)/4);
  ctx.font='10px sans-serif';ctx.textAlign='right';ctx.textBaseline='middle';
  for(let g=Math.ceil(vmin/step)*step; g<=vmax+1e-9; g+=step){
    const y=yof(g);
    ctx.strokeStyle='#1e3047';ctx.lineWidth=1;
    ctx.beginPath();ctx.moveTo(x0,y);ctx.lineTo(W-padR,y);ctx.stroke();
    ctx.fillStyle='#7f97b0';ctx.fillText(step<1?g.toFixed(1):g.toFixed(0),x0-6,y);
  }
  // 零线（在可视范围内时）
  if(vmin<0&&vmax>0){const y=yof(0);ctx.strokeStyle='#2c4a6b';ctx.beginPath();ctx.moveTo(x0,y);ctx.lineTo(W-padR,y);ctx.stroke()}
  // 阈值线：仅落在可视范围内才绘制
  [[lv.level1,'#ffd23f'],[lv.level2,'#ff9f40'],[lv.level3,'#ff6273']].forEach(t=>{
    [t[0],-t[0]].forEach(v=>{ if(v>=vmin&&v<=vmax){
      const y=yof(v);ctx.save();ctx.setLineDash([5,4]);ctx.globalAlpha=.75;ctx.strokeStyle=t[1];
      ctx.beginPath();ctx.moveTo(x0,y);ctx.lineTo(W-padR,y);ctx.stroke();ctx.restore();
    }});
  });

  // ---- X 轴：按点序均分，底部标注实际时间 ----
  const n=arr.length;
  const xof=i=>x0+(n<=1?plotW/2:i/(n-1)*plotW);
  ctx.textAlign='center';ctx.textBaseline='top';ctx.fillStyle='#7f97b0';
  const labelCount=Math.min(6,n);
  for(let k=0;k<labelCount;k++){
    const i=labelCount===1?0:Math.round(k*(n-1)/(labelCount-1));
    ctx.fillText(hms(arr[i].t),xof(i),y0+plotH+7);
  }

  // 曲线 + 数据点（按等级上色）
  ctx.beginPath();ctx.moveTo(xof(0),yof(arr[0].v*1000));
  arr.forEach((p,i)=>ctx.lineTo(xof(i),yof(p.v*1000)));
  ctx.strokeStyle='#00d9ff';ctx.lineWidth=2;ctx.stroke();
  arr.forEach((p,i)=>{ctx.fillStyle=LV[p.grade]||'#00d9ff';ctx.beginPath();ctx.arc(xof(i),yof(p.v*1000),3,0,7);ctx.fill()});

  // ---- 悬停提示：十字准线 + 数值气泡 ----
  if(chartHover && chartHover.index<n){
    const i=chartHover.index, p=arr[i];
    const hx=xof(i), hy=yof(p.v*1000);
    ctx.save();
    ctx.strokeStyle='rgba(0,217,255,.55)';ctx.lineWidth=1;ctx.setLineDash([4,4]);
    ctx.beginPath();ctx.moveTo(hx,y0);ctx.lineTo(hx,y0+plotH);ctx.stroke();   // 竖准线
    ctx.beginPath();ctx.moveTo(x0,hy);ctx.lineTo(W-padR,hy);ctx.stroke();     // 横准线
    ctx.restore();
    ctx.fillStyle='#fff';ctx.beginPath();ctx.arc(hx,hy,4.5,0,7);ctx.fill();
    // 气泡内容：时间 + 电压 + 等级
    const val=(p.v*1000);
    const line1=hms(p.t), line2=(val>0?'+':'')+fmtNum(val)+' V';
    const lvName=['正常','一级报警','二级报警','三级报警'][p.grade]||'';
    // 每行用各自的字体测量：数值是 bold 15px，统一按 11px 量会偏窄导致文字溢出框外
    ctx.font='11px sans-serif';   const w1=ctx.measureText(line1).width;
    ctx.font='bold 15px sans-serif'; const w2=ctx.measureText(line2).width;
    ctx.font='10px sans-serif';   const w3=ctx.measureText(lvName).width;
    const w=Math.max(w1,w2,w3)+36;   // 左右各 18px 内距，避免大字贴边
    const h=54;
    let bx=hx+12, by=hy-h-12;
    if(bx+w>W-6) bx=hx-w-12;   // 右侧空间不足则翻到左边
    if(by<y0) by=hy+12;        // 顶部空间不足则翻到下方
    ctx.fillStyle='rgba(6,20,42,.96)';ctx.strokeStyle='#1d5b9e';ctx.lineWidth=1;
    ctx.beginPath();ctx.roundRect?ctx.roundRect(bx,by,w,h,6):ctx.rect(bx,by,w,h);ctx.fill();ctx.stroke();
    ctx.textAlign='left';ctx.textBaseline='top';
    ctx.fillStyle='#7fa8d4';ctx.font='11px sans-serif';ctx.fillText(line1,bx+10,by+8);
    ctx.fillStyle=LV[p.grade]||'#00d9ff';ctx.font='bold 15px sans-serif';ctx.fillText(line2,bx+10,by+23);
    ctx.fillStyle='#7f97b0';ctx.font='10px sans-serif';ctx.fillText(lvName,bx+10,by+41);
  }

  ctx.restore();
  $('#cRange').textContent=`自适应 ${vmin.toFixed(0)} ~ ${vmax.toFixed(0)} V`;
}

/* 趋势图 canvas 自适应卡片尺寸（消除留白） */
function fitChart(){
  const cv=$('#chart');
  const r=cv.getBoundingClientRect();
  // 视图隐藏时 rect 为 0，若据此把缓冲区设成 1x1 会破坏 canvas 固有宽高比，
  // 导致切回后 flex 按 1:1 算出偏大高度（并被 ResizeObserver 固化）。隐藏时直接跳过。
  if(r.width<2||r.height<2) return;
  const dpr=window.devicePixelRatio||1;
  const w=Math.max(1,Math.round(r.width*dpr)), h=Math.max(1,Math.round(r.height*dpr));
  if(cv.width!==w||cv.height!==h){cv.width=w;cv.height=h}
  drawChart();
}

/* 趋势图鼠标悬停 */
(function(){
  const cv=$('#chart');
  function locate(e){
    const r=cv.getBoundingClientRect();
    // 与绘制统一使用 CSS 像素坐标（drawChart 已按 DPR 缩放上下文）
    const cx=e.clientX-r.left, cy=e.clientY-r.top;
    const arr=chartData[selectedId]||[];
    if(!arr.length||cx<52||cx>r.width-16||cy<16||cy>r.height-26){chartHover=null;return false}
    const n=arr.length;
    const idx=Math.round((cx-52)/(r.width-52-16)*(n-1));
    chartHover={x:cx,y:cy,index:Math.max(0,Math.min(n-1,idx))};
    return true;
  }
  cv.addEventListener('mousemove',e=>{ if(locate(e)) drawChart(); });
  cv.addEventListener('mouseleave',()=>{ if(chartHover){chartHover=null;drawChart()} });
})();
