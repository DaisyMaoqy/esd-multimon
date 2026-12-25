/* features/data.js — IPC 事件接线：数据到达、配置、采集状态、通知 */
api.onData(d=>{
  devices=d.devices; window._links=d.links;
  // 首次有数据、或保存配置后原选中点位已不存在时，自动选中第一个在线点位
  ensureSelection();
  d.devices.forEach(x=>{
    if(x.online&&!x.waiting){
      (chartData[x.deviceId]=chartData[x.deviceId]||[]).push({t:x.ts||Date.now(),v:x.value,grade:x.grade});
      if(chartData[x.deviceId].length>MAXPT)chartData[x.deviceId].shift();
      // 分级蜂鸣（等级变化时触发，升/降都响；降到 0 级正常态不响；节流1.2s，略大于采集周期）
      if(config&&config.beep&&x.gradeChanged&&x.grade>=1){
        const nowT=Date.now();
        if(!lastBeep[x.deviceId]||nowT-lastBeep[x.deviceId]>1200){lastBeep[x.deviceId]=nowT;beep(x.grade);}
      }
    }
  });
  renderTable();updateKpis();drawGauge();drawChart();
});
api.onConfig(c=>{config=c;renderConfig();syncBeepBtn();ensureSelection();drawGauge();drawChart()});
api.onCollectState(s=>{collecting=s.collecting;$('#startBtn').style.display=collecting?'none':'';$('#stopBtn').style.display=collecting?'':'none';$('#collectDot').className='dot '+(collecting?'on':'off');$('#collectText').textContent=collecting?'采集中':'未采集';$('#csvChk').checked=s.saveCsv});
api.onAppError(m=>hint(m,true));
api.onNotice&&api.onNotice(n=>hint(n.msg, n.level==='warn'));
api.onCsvInfo(d=>{$('#csvName').textContent=pathName(d.file)});
api.onCsvDone(d=>{$('#csvName').textContent=pathName(d.file);$('#csvCount').textContent=d.count;hint(`采集结束，已保存 ${d.count} 条 → ${pathName(d.file)}`)});
api.onTestResult(r=>{hint(`${r.host}:${r.port} ${r.ok?'✓ 连接成功':'✗ '+r.msg}`,!r.ok)});

// 风机状态：启动拉取全量，之后按广播增量更新
(async()=>{ try{ fanStates=(await api.getAllFanStates())||{}; renderTable(); }catch(_){} })();
api.onFanState(p=>{
  if(p&&p.relayId){ fanStates[p.relayId]=Object.assign({},fanStates[p.relayId],p.state); renderTable(); }
});
