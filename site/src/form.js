<script>
(function(){
[].forEach.call(document.querySelectorAll('#cbsite form[data-cb-form]'),function(f){
  f.addEventListener('submit',function(e){e.preventDefault();
    var err=f.querySelector('.err'),bad=[];
    [].forEach.call(f.querySelectorAll('[aria-invalid]'),function(x){x.removeAttribute('aria-invalid')});
    [].forEach.call(f.querySelectorAll('[required]'),function(x){var v=(x.value||'').trim(),ok=x.type==='checkbox'?x.checked:!!v;
      if(ok&&x.type==='email')ok=/^\S+@\S+\.\S+$/.test(v);if(ok&&x.type==='tel')ok=v.replace(/\D/g,'').length>=10;
      if(ok&&x.name==='postcode')ok=/^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i.test(v);
      if(!ok){x.setAttribute('aria-invalid','true');bad.push(x)}});
    if(bad.length){err.textContent='Please check the highlighted fields.';bad[0].focus();return}
    if(f.website&&f.website.value)return;
    var fd=new FormData(),seen={};
    [].forEach.call(f.elements,function(x){if(!x.name||x.name==='website'||seen[x.name])return;
      if(x.type==='checkbox'||x.type==='radio'){seen[x.name]=1;var vals=[].map.call(f.querySelectorAll('[name="'+x.name+'"]:checked'),function(c){return c.value});if(vals.length)fd.append(x.name,vals.join('|'));return}
      if(x.value)fd.append(x.name,x.value.trim())});
    fd.append('route',f.getAttribute('data-cb-form'));fd.append('page',location.href.split('?')[0]);
    var b=f.querySelector('[type=submit]'),label=b.textContent;b.textContent='Sending…';b.disabled=true;
    fetch('{{SIGNUP_ENDPOINT}}',{method:'POST',body:fd}).then(function(r){return r.json()}).then(function(j){if(!j.ok)throw new Error((j.errors||[]).join('; '));
      f.innerHTML='<div class="form-ok" tabindex="-1">Thank you. We’ve got your '+(f.getAttribute('data-cb-form')==='lsp'?'application':'enquiry')+' (reference '+j.reference+') and will reply by the next working day.</div>';f.firstChild.focus()})
    .catch(function(x){b.disabled=false;b.textContent=label;err.textContent='That didn’t send ('+x.message+'). Please try again.'})});
});
})();
</script>
