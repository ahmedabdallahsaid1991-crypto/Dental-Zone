(function(){
  function on(id, ev, fn){ const el = document.getElementById(id); if(el) el.addEventListener(ev, fn); }
  on('qAddBtn','click', function(){ try{ window.__gov.queueAdd(); }catch(e){ console.error(e); } });
  on('diaryModeBtn','click', function(){ try{ window.__gov.diaryMode(true); }catch(e){ console.error(e); } });
  on('queueModeBtn','click', function(){ try{ window.__gov.diaryMode(false); }catch(e){ console.error(e); } });
  on('diaryPrev','click', function(){ try{ window.__gov.diaryShift(-1); }catch(e){ console.error(e); } });
  on('diaryNext','click', function(){ try{ window.__gov.diaryShift(1); }catch(e){ console.error(e); } });
  on('diaryToday','click', function(){ try{ window.__gov.diaryToday(); }catch(e){ console.error(e); } });
  on('diaryDate','change', function(e){ try{ window.__gov.diarySet(e.target.value); }catch(err){ console.error(err); } });
  on('pkAddBtn','click', function(){ try{ window.__gov.pkgAdd(); }catch(e){ console.error(e); } });
  on('govSearchInput','input', function(e){ try{ window.__gov.search(e.target.value); }catch(err){ console.error(err); } });
  document.addEventListener('click', function(e){
    const box = document.getElementById('govSearchResults');
    if(box && !e.target.closest('#govSearchWrap')) box.style.display='none';
  });
}());
