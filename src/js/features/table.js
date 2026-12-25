/* features/table.js — 总览表格与 KPI 指标 */
function renderTable(){
  const tb=$('#tbl tbody');
  // 在线优先，离线/未出数置后；稳定排序保留各组内原有顺序
  const rows=devices.slice().sort((a,b)=>{
    const ao=(a.online&&!a.waiting)?0:1, bo=(b.online&&!b.waiting)?0:1;
    return ao-bo;
  });
  // 复用行，增量更新
  const ids=rows.map(d=>d.deviceId);
  if(tb.childElementCount!==ids.length || [...tb.children].some((tr,i)=>tr.dataset.id!==ids[i])){
    tb.innerHTML='';
    rows.forEach(d=>{
      const tr=el('tr');tr.dataset.id=d.deviceId;
      tr.innerHTML=`<td><span class="ellip" title="${d.deviceId}">${d.deviceId}</span></td><td>${d.label||''}</td>
        <td class="tag-l">${d.host||''}:${d.port||''}</td><td>${d.slave||''}</td>
        <td class="vol"></td><td class="st"></td><td class="tp"></td>
        <td class="hm"></td><td class="fan"></td><td class="tm muted"></td>`;
      tr.onclick=()=>selectDevice(d.deviceId);
      tb.appendChild(tr);
    });
  }
  rows.forEach((d,i)=>{
    const tr=tb.children[i]; if(!tr)return;
    const vol=tr.querySelector('.vol'), st=tr.querySelector('.st');
    if(d.waiting||!d.online){vol.textContent='--';vol.style.color='var(--sub)';st.innerHTML='<span class="offline">离线</span>'}
    else{
      vol.textContent=fmtVol(d.value)+' V';
      vol.style.color=d.grade>=1?LV[d.grade]:'var(--ink)';
      st.innerHTML=`<span class="pill" style="background:${LV[d.grade]}">${LVN[d.grade]}</span>`;
    }
    tr.querySelector('.tp').textContent=d.temperature!=null?d.temperature:'-';
    tr.querySelector('.hm').textContent=d.humidity!=null?d.humidity:'-';
    tr.querySelector('.fan').innerHTML=fanCell(d);
    tr.querySelector('.tm').textContent=d.date?d.date.split(' ')[1]||d.date:'';
    if(d.deviceId===selectedId)tr.classList.add('sel');else tr.classList.remove('sel');
  });
}

// 风机状态分类：未联动 / 待机 / 离线 / 运行 / 故障
function fanCell(d){
  if(!d.relayId) return '<span class="fan-tag none">—</span>';
  const f=fanStates[d.relayId];
  if(!f) return '<span class="fan-tag idle">待机</span>';
  if(f.connected===false) return '<span class="fan-tag offline">离线</span>';
  if(f.state==='FAULT') return '<span class="fan-tag fault">故障</span>';
  if(['ON','MANUAL_ON','START_PENDING','STOP_PENDING'].includes(f.state)) return '<span class="fan-tag run">运行</span>';
  return '<span class="fan-tag idle">待机</span>';
}
function updateKpis(){
  const on=devices.filter(d=>d.online&&!d.waiting);
  const alarm=on.filter(d=>d.grade>=1);
  let worst=0,wd=null;on.forEach(d=>{if(d.grade>worst){worst=d.grade;wd=d}});
  $('#kTotal').textContent=devices.length;
  $('#kOnline').textContent=on.length;
  $('#kOffline').textContent=devices.length-on.length;
  $('#kAlarm').textContent=alarm.length;
  $('#kWorst').textContent=worst?LVN[worst]+'报警':'正常';
  $('#kWorst').style.color=worst?LV[worst]:'var(--green)';
  const lc=window._links||[];$('#linkOn').textContent=lc.filter(l=>l.connected).length+'/'+lc.length;
}
