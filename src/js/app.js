/* app.js — 初始化入口：读取配置、建空表、同步 canvas 尺寸 */
(async()=>{
  config=await api.getConfig();
  renderConfig();syncBeepBtn();
  // 先按配置的通道建空表
  devices=[];renderTable();
  fitChart();
})();
window.addEventListener('resize',fitChart);
if(window.ResizeObserver) new ResizeObserver(fitChart).observe(document.querySelector('.chart-card'));
