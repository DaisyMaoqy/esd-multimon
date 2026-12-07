/* features/tabs.js — 标签页切换与采集控制按钮 */
document.querySelectorAll('.tab').forEach(t=>t.onclick=()=>{
  document.querySelectorAll('.tab').forEach(x=>x.classList.remove('active'));
  document.querySelectorAll('.view').forEach(x=>x.classList.remove('active'));
  t.classList.add('active');$('#v-'+t.dataset.v).classList.add('active');
  // 切回监控页后布局完成，重新同步 canvas 分辨率，避免高度漂移
  if(t.dataset.v==='mon') requestAnimationFrame(()=>requestAnimationFrame(fitChart));
});
$('#startBtn').onclick=()=>{api.start({saveCsv:$('#csvChk').checked});hint('已开始采集')};
$('#stopBtn').onclick=()=>api.stop();
$('#floatBtn').onclick=()=>api.toggleFloat();
