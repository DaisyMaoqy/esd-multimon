/* features/buzzer.js — 分级蜂鸣与蜂鸣开关 */
const AU={1:new Audio('audio/di.mp3'),2:new Audio('audio/didi.mp3'),3:new Audio('audio/dididi.mp3')};
function beep(lv){try{const a=AU[lv];if(a){a.currentTime=0;a.play().catch(()=>{})}}catch(e){}}
function syncBeepBtn(){const b=$('#beepBtn');if(!config)return;b.textContent=config.beep?'🔊 蜂鸣开':'🔇 蜂鸣关';b.classList.toggle('on',config.beep)}
$('#beepBtn').onclick=()=>{config.beep=!config.beep;api.setBeep(config.beep);syncBeepBtn()};
