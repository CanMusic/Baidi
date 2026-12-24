// Changfeng UX 2bafd35 · server/login-page.js
export const LOGIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<link rel="icon" type="image/svg+xml" href="/changfeng/assets/favicon.svg">
<title>Baidi Server</title>
<link rel="stylesheet" href="/changfeng/_login.css">
</head>
<body>
<main>
<h1>Baidi Server</h1>
<p class="sub">Enter your authenticator code</p>
<form id="login" method="post" action="/changfeng/api/auth/login">
<input id="code" name="code" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="one-time-code" autocapitalize="off" autocorrect="off" spellcheck="false" aria-label="Verification code" placeholder="000000" autofocus>
</form>
<p id="msg" class="msg" role="alert" aria-live="polite"></p>
</main>
<script src="/changfeng/_login.js"></script>
</body>
</html>
`;

export const LOGIN_CSS = `*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{background:#1e1e1e;color:#d4d4d4;font-family:Menlo,Consolas,"DejaVu Sans Mono",monospace;display:flex;align-items:center;justify-content:center;padding:env(safe-area-inset-top) 16px env(safe-area-inset-bottom)}
main{width:100%;max-width:320px;text-align:center}
h1{font-size:22px;font-weight:600;margin:0 0 8px}
.sub{margin:0 0 28px;color:#8a8a8a;font-size:14px}
input{width:100%;background:#252526;color:#d4d4d4;border:1px solid #3c3c3c;border-radius:8px;padding:14px 12px;font:inherit;font-size:28px;letter-spacing:.4em;text-align:center;outline:none;-webkit-appearance:none}
input:focus{border-color:#569cd6}
input:disabled{opacity:.6}
.msg{min-height:20px;margin:14px 0 0;color:#f48771;font-size:14px}
`;

export const LOGIN_JS = `(function(){
var input=document.getElementById('code'),msg=document.getElementById('msg'),busy=false;
function show(t){msg.textContent=t||'';}
function submit(code){
  if(busy||!/^\\d{6}$/.test(code))return;
  busy=true;input.disabled=true;show('');
  fetch('/changfeng/api/auth/login',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Requested-With':'changfeng'},body:JSON.stringify({code:code})})
  .then(function(r){
    if(r.ok){location.reload();return;}
    return r.json().catch(function(){return {};}).then(function(j){
      if(r.status===429){show('Too many attempts. Try again in '+(j.retryAfter||'a few')+' s');}
      else{show('Invalid verification code');}
      fail();
    });
  })
  .catch(function(){show('Network error');fail();});
}
function fail(){busy=false;input.disabled=false;input.value='';input.focus();}
document.getElementById('login').addEventListener('submit',function(event){
  event.preventDefault();
  submit(input.value);
});
input.addEventListener('paste',function(event){
  var digits=event.clipboardData.getData('text').replace(/\\D/g,'');
  if(digits.length!==6)return;
  event.preventDefault();
  input.value=digits;
  submit(digits);
});
input.addEventListener('input',function(){
  var v=input.value.replace(/\\D/g,'').slice(0,6);
  input.value=v;
  if(v.length===6&&!busy)submit(v);
});
input.focus();
})();
`;
