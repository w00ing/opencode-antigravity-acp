"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const r=require("solid-js/web"),g=require("solid-js"),H=require("@opencode/plugin/gui"),qe=require("@opencode/plugin/rpc"),re={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},B={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:["auto","accept-edits","default","plan"]},codeModeEnabled:{type:"boolean"},starting:{type:"boolean"},acpSessionId:{anyOf:[{type:"string"},{type:"null"}]},connected:{type:"boolean"},busy:{type:"boolean"},phase:{anyOf:[{type:"string",enum:["preparing","waiting","started"]},{type:"null"}]},waitMs:{anyOf:[{type:"number",minimum:0},{type:"null"}]},firstUpdateMs:{anyOf:[{type:"number",minimum:0},{type:"null"}]},contextUsed:{type:"integer",minimum:0},contextSize:{type:"integer",minimum:1},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:{anyOf:[{type:"string"},{type:"null"}]},cooldownUntil:{anyOf:[{type:"number"},{type:"null"}]}},required:["sessionID","mode","codeModeEnabled","starting","acpSessionId","connected","busy","phase","waitMs","firstUpdateMs","modelCount","relayedToolCount","lastError","cooldownUntil"],additionalProperties:!1},we={unavailable:{type:"object",properties:{},additionalProperties:!1}},De=qe.Rpc.define({id:"antigravity-acp",methods:{getState:{input:re,output:B},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:["auto","accept-edits","default","plan"]}},required:["sessionID","mode"],additionalProperties:!1},output:B},setCodeMode:{input:{type:"object",properties:{sessionID:{type:"string"},codeModeEnabled:{type:"boolean"}},required:["sessionID","codeModeEnabled"],additionalProperties:!1},output:B,errors:we},resetSession:{input:re,output:B,errors:we},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:B},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}}},events:{stateChanged:{schema:re}}});var Le=r.template("<p class=agy-hint>First activity: <!>s after dispatch."),He=r.template("<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><p class=agy-hint>Use /agy-reset after the turn finishes, or stop it first. The next prompt starts a fresh native ACP session with up to 16k characters of recent text and current supported attachments. OpenCode history stays intact. Reattach old media and recreate tool results as needed.</p><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div><p class=agy-hint></p></div><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>ACP mode</span><span class=agy-sec-badge></span></div><div role=group class=agy-bridge-seg><button type=button class=agy-bridge-btn><span>Pure ACP</span></button><button type=button class=agy-bridge-btn><span>+ Code Mode</span></button></div><p class=agy-hint></p></div><div class=agy-actions>"),Be=r.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),Ge=r.template("<span class=agy-check-icon aria-hidden=true>"),We=r.template("<button type=button class=agy-seg-btn><span>");const Fe="antigravity-acp",ne=[1e3,3e3,6e3,1e4,2e4,4e4,6e4],Ce="The next prompt starts a fresh native ACP session with up to 16k characters of recent text and current supported attachments. OpenCode history stays intact. Reattach old media and recreate tool results as needed.",Ne=`Use /agy-reset after the turn finishes, or stop it first. ${Ce}`;function O(n){if(n?.phase==="preparing")return"Preparing";if(n?.phase==="waiting")return n.waitMs==null?"Waiting":`${n.waitMs>=2e4?"Slow start":"Waiting"} · ${Math.floor(n.waitMs/1e3)}s+`;if(n?.phase==="started"||n?.busy)return"Running";if(n?.starting)return"Starting…"}const ae={auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},ie=[{id:"auto",label:"Auto",detail:"AGY may still ask for permission in Auto mode."},{id:"accept-edits",label:"Accept edits",detail:"Approves file edits; prompts before shell commands."},{id:"default",label:"Ask",detail:"Prompts before file edits and shell commands."},{id:"plan",label:"Plan",detail:"Creates a plan before executing changes."}];function se(n){if(n instanceof Error)return n.message;if(typeof n=="string")return n;try{const w=JSON.stringify(n);return w===void 0?String(n):w}catch{return String(n)}}const Je=`
.agy-pop {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 4px 4px;
  box-sizing: border-box;
  color: var(--v2-text-text-base, #fafafa);
  font-family: var(--v2-font-family-sans, ui-sans-serif, system-ui, -apple-system, sans-serif);
  font-size: 13px;
  line-height: 18px;
  letter-spacing: -0.04px;
  font-variant-numeric: tabular-nums;
}

.agy-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-status-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.agy-dot {
  width: 7px;
  height: 7px;
  flex-shrink: 0;
  border-radius: 999px;
  background: var(--v2-text-text-faint, #777777);
}
.agy-dot[data-state="connected"] { background: var(--v2-state-fg-success, #4ade80); }
.agy-dot[data-state="busy"] {
  background: var(--v2-state-fg-info, #60a5fa);
  animation: agy-pulse 1.5s ease-in-out infinite;
}
.agy-dot[data-state="cooldown"] { background: var(--v2-state-fg-warning, #f59e0b); }
.agy-dot[data-state="error"] { background: var(--v2-state-fg-danger, #f87171); }

@keyframes agy-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.42; }
}
:root[data-motion="reduce"] .agy-dot[data-state="busy"] { animation: none; }
@media (prefers-reduced-motion: reduce) {
  .agy-dot[data-state="busy"] { animation: none; }
}

.agy-status-text {
  font-size: 12.5px;
  font-weight: 530;
  color: var(--v2-text-text-base, #fafafa);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agy-meta-chips {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.agy-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-muted, #aeaeae);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
}

.agy-alert {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 9px;
  border-radius: 7px;
  font-size: 12px;
  line-height: 16px;
  word-break: break-word;
  border: 0.5px solid var(--v2-state-border-danger, rgba(248, 113, 113, 0.3));
  background: var(--v2-state-bg-danger, rgba(127, 29, 29, 0.35));
  color: var(--v2-state-fg-danger, #fca5a5);
}
.agy-alert[data-tone="warning"] {
  border-color: var(--v2-state-border-warning, rgba(245, 158, 11, 0.35));
  background: var(--v2-state-bg-warning, rgba(120, 53, 15, 0.35));
  color: var(--v2-state-fg-warning, #fcd34d);
}
.agy-alert-icon {
  flex-shrink: 0;
  margin-top: 1px;
}
.agy-alert-body {
  min-width: 0;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.agy-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.agy-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.agy-sec-title {
  font-size: 11px;
  font-weight: 530;
  line-height: 15px;
  color: var(--v2-text-text-faint, #888888);
  user-select: none;
}

.agy-sec-badge {
  font-size: 11px;
  font-weight: 500;
  line-height: 15px;
  color: var(--v2-text-text-muted, #aeaeae);
}

.agy-mode-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}

.agy-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-block-size: 30px;
  padding: 5px 9px;
  border-radius: 6px;
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
  background: var(--v2-background-bg-base, #161616);
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 480;
  line-height: 16px;
  text-align: left;
  cursor: pointer;
  transition: background-color 100ms ease, border-color 100ms ease, color 100ms ease;
}
.agy-seg-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-seg-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  border-color: var(--v2-border-border-strong, rgba(255, 255, 255, 0.2));
  color: var(--v2-text-text-base, #fafafa);
  font-weight: 540;
}
.agy-seg-btn[aria-pressed="true"] .agy-check-icon {
  color: var(--v2-state-fg-success, #4ade80);
}
.agy-seg-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-seg-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-bridge-seg {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 3px;
  padding: 3px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-bridge-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-block-size: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease;
}
.agy-bridge-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-bridge-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-base, #fafafa);
  box-shadow: var(--v2-elevation-elements, inset 0 0 0 0.5px rgba(255, 255, 255, 0.14));
  font-weight: 540;
}
.agy-bridge-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-bridge-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-hint {
  margin: 0;
  font-size: 11.5px;
  line-height: 15px;
  color: var(--v2-text-text-muted, #9a9a9a);
}

.agy-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  padding-top: 8px;
  border-top: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-action-btn {
  width: 100%;
  min-width: 0;
  justify-content: center;
}
`,Ye=H.Plugin.define({setup(n){n.add(H.Style,Je);const w=()=>n.client.rpc(De),N=new Map,y=new Map,J=new Map,R=new Map,U=e=>{const t=(J.get(e)??0)+1;return J.set(e,t),t},A=e=>{let t=N.get(e);return t||(t=g.createSignal(void 0),N.set(e,t)),t},j=e=>({...e?{location:{directory:e}}:{},signal:n.signal}),G=(e,t,i)=>{if(!y.get(e)||n.signal.aborted||t.sessionID!==e||i<(R.get(e)??0))return;R.set(e,i);const[,o]=A(e);o(t)},E=(e,t)=>{const i=y.get(e);!i||i.directory!==t||n.signal.aborted||i.dirty||(i.attempt=0,i.thresholdChecked=!1,i.dirty=!0,clearTimeout(i.timer),i.reading||queueMicrotask(()=>Y(e,i)))},Y=async(e,t)=>{if(y.get(e)!==t||n.signal.aborted)return;t.dirty=!1,t.reading=!0,t.timer=void 0,t.lastRead=performance.now();const i=U(e);try{const u=await w().getState({sessionID:e},{location:{directory:t.directory},signal:t.controller.signal});!t.dirty&&y.get(e)===t&&G(e,u,i)}catch{y.get(e)===t&&i>=(R.get(e)??0)&&A(e)[1](void 0)}finally{if(t.reading=!1,y.get(e)!==t||n.signal.aborted)return;const u=g.untrack(A(e)[0]);if(t.dirty)t.timer=setTimeout(()=>Y(e,t),100);else if((!u||t.running||O(u))&&t.attempt<ne.length){let o=ne[t.attempt++];if(!t.thresholdChecked&&u?.phase==="waiting"&&u.waitMs!=null&&u.waitMs<2e4){const v=2e4-u.waitMs;v<=o&&(o=Math.max(250,v),t.thresholdChecked=!0)}t.timer=setTimeout(()=>Y(e,t),o)}}};function W(e,t){y.get(e)===t&&(y.delete(e),t.controller.abort(),clearTimeout(t.timer),t.off?.(),R.set(e,U(e)),A(e)[1](void 0))}function Se(e){const{id:t,directory:i}=e,u=n.client,o=e.server?.data?.session?.status?.(t),v=o==="running";let l=y.get(t);if(!l||l.directory!==i||l.client!==u){l&&W(t,l),l={directory:i,client:u,running:v,refs:0,reading:!1,dirty:!1,attempt:0,thresholdChecked:!1,lastRead:performance.now(),controller:new AbortController},y.set(t,l);const C=w(),f=()=>{y.get(t)===l&&E(t,i)};try{l.off=C.events?.on?.("stateChanged",$=>{$?.location?.directory===i&&$.data?.sessionID===t&&f()})}catch{}C.warmSession({sessionID:t},{location:{directory:i},signal:l.controller.signal}).then(f,f),f()}else l.running!==v?(l.running=v,E(t,i)):!o&&!l.off&&!l.reading&&!l.timer&&l.attempt<ne.length&&performance.now()-l.lastRead>=2e3&&E(t,i);const p=l;p.refs++,g.onCleanup(()=>{p.refs--,queueMicrotask(()=>{p.refs||W(t,p)})})}function Me(e){const t=g.createUniqueId(),[i,u]=g.createSignal(null),[o,v]=g.createSignal(!1),[l,p]=g.createSignal(!1),[C,f]=g.createSignal(null),[$,q]=g.createSignal(Date.now()),_=()=>e.session.id,F=()=>e.session.directory,m=()=>A(_())[0](),D=()=>!m()||!!O(m())||i()!==null||o()||e.session.server?.data?.session?.status?.(_())==="running";g.createEffect(()=>{const a=_(),s=F();g.untrack(()=>E(a,s))}),g.createEffect(()=>{const a=m()?.cooldownUntil;if(!a||a<=Date.now())return;q(Date.now());const s=setInterval(()=>{const c=Date.now();q(c),c>=a&&clearInterval(s)},1e3);g.onCleanup(()=>clearInterval(s))});const V=()=>m()?.mode??"auto",z=()=>m()?.codeModeEnabled??!0,ke=()=>ie.find(a=>a.id===V())??ie[0],Q=()=>{const a=m()?.cooldownUntil;if(!a)return 0;const s=a-$();return s>0?Math.ceil(s/1e3):0},Ae=()=>{const a=m();return O(a)?"busy":Q()>0?"cooldown":a?.lastError?"error":a?.connected?"connected":"idle"},$e=()=>{const a=m(),s=O(a);if(s)return s;const c=Q();return c>0?`Cooldown · ${c}s`:a?.lastError?"Error":a?.connected?"Connected":"Standby"},Pe=()=>{const a=C();if(a)return{tone:"danger",text:a};const s=Q(),c=m();if(s>0)return{tone:"warning",text:`Circuit breaker paused requests for ${s}s after upstream API error${c?.lastError?`: ${c.lastError}`:"."}`};if(c?.lastError)return{tone:"danger",text:c.lastError}},de=()=>{const a=m();return a?a.codeModeEnabled?a.relayedToolCount>0?`Code Mode (${a.relayedToolCount})`:"Code Mode":"Pure ACP":"Code Mode"},Ee=async a=>{if(D()||V()===a)return;const s=_(),c=F();f(null),u(a);const I=U(s);try{const k=await w().setMode({sessionID:s,mode:a},j(c));G(s,k,I)}catch(k){f(se(k))}finally{u(null)}},le=async a=>{if(D()||z()===a)return;const s=_(),c=F();f(null),v(!0);const I=U(s);try{const k=await w().setCodeMode({sessionID:s,codeModeEnabled:a},j(c));G(s,k,I),n.toast.show({title:"ACP mode updated",description:a?"Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)":"Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",variant:"success"})}catch(k){f(se(k))}finally{v(!1)}},_e=async()=>{if(l())return;const a=_(),s=F();f(null),p(!0);try{const c=await w().reloadModels({},j(s));E(a,s),n.toast.show({title:"Antigravity models refreshed",description:`${c.modelCount} models available`,variant:"success"})}catch(c){f(se(c))}finally{p(!1)}},ce=`${t}-mode`,ge=`${t}-mode-hint`,ue=`${t}-bridge`,X=`${t}-bridge-hint`;return(()=>{var a=He(),s=a.firstChild,c=s.firstChild,I=c.firstChild,k=I.nextSibling,ze=c.nextSibling,Ie=ze.firstChild,pe=s.nextSibling,Z=pe.nextSibling,fe=Z.firstChild,Te=fe.firstChild,ee=fe.nextSibling,be=ee.nextSibling,ye=Z.nextSibling,ve=ye.firstChild,me=ve.firstChild,Oe=me.nextSibling,te=ve.nextSibling,P=te.firstChild,Re=P.firstChild,T=P.nextSibling,Ue=T.firstChild,he=te.nextSibling,je=ye.nextSibling;return r.insert(k,$e),r.insert(Ie,de),r.insert(a,r.createComponent(g.Show,{get when(){return m()?.firstUpdateMs!=null},get children(){var d=Le(),h=d.firstChild,S=h.nextSibling;return S.nextSibling,r.insert(d,()=>((m()?.firstUpdateMs??0)/1e3).toFixed(1),S),d}}),pe),r.insert(a,r.createComponent(g.Show,{get when(){return Pe()},children:d=>(()=>{var h=Be(),S=h.firstChild,x=S.nextSibling;return r.insert(S,r.createComponent(n.ui.Icon,{get name(){return d().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),r.insert(x,()=>d().text),r.effect(M=>{var b=d().tone,L=d().text;return b!==M.e&&r.setAttribute(h,"data-tone",M.e=b),L!==M.t&&r.setAttribute(h,"title",M.t=L),M},{e:void 0,t:void 0}),h})()}),Z),r.setAttribute(Te,"id",ce),r.setAttribute(ee,"aria-labelledby",ce),r.insert(ee,r.createComponent(g.For,{each:ie,children:d=>{const h=()=>V()===d.id,S=()=>i()===d.id;return(()=>{var x=We(),M=x.firstChild;return x.$$click=()=>{Ee(d.id)},r.setAttribute(x,"aria-describedby",ge),r.insert(M,()=>d.label),r.insert(x,r.createComponent(g.Show,{get when(){return!S()},get fallback(){return r.createComponent(n.ui.Loader,{size:"small"})},get children(){return r.createComponent(g.Show,{get when(){return h()},get children(){var b=Ge();return r.insert(b,r.createComponent(n.ui.Icon,{name:"check-small",size:"small"})),b}})}}),null),r.effect(b=>{var L=h(),xe=D();return L!==b.e&&r.setAttribute(x,"aria-pressed",b.e=L),xe!==b.t&&(x.disabled=b.t=xe),b},{e:void 0,t:void 0}),x})()}})),r.setAttribute(be,"id",ge),r.insert(be,()=>ke().detail),r.setAttribute(me,"id",ue),r.insert(Oe,de),r.setAttribute(te,"aria-labelledby",ue),P.$$click=()=>{le(!1)},r.setAttribute(P,"aria-describedby",X),r.insert(P,r.createComponent(g.Show,{get when(){return r.memo(()=>!!o())()&&z()},get children(){return r.createComponent(n.ui.Loader,{size:"small"})}}),Re),T.$$click=()=>{le(!0)},r.setAttribute(T,"aria-describedby",X),r.insert(T,r.createComponent(g.Show,{get when(){return r.memo(()=>!!o())()&&!z()},get children(){return r.createComponent(n.ui.Loader,{size:"small"})}}),Ue),r.setAttribute(he,"id",X),r.insert(he,()=>z()?"Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context).":"Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context)."),r.insert(je,r.createComponent(n.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return l()},class:"agy-action-btn",onClick:()=>{_e()},get children(){return`Models (${m()?.modelCount??9})`}})),r.effect(d=>{var h=Ae(),S=!z(),x=D(),M=z(),b=D();return h!==d.e&&r.setAttribute(I,"data-state",d.e=h),S!==d.t&&r.setAttribute(P,"aria-pressed",d.t=S),x!==d.a&&(P.disabled=d.a=x),M!==d.o&&r.setAttribute(T,"aria-pressed",d.o=M),b!==d.i&&(T.disabled=d.i=b),d},{e:void 0,t:void 0,a:void 0,o:void 0,i:void 0}),a})()}n.add(H.ComposerPill,{id:"controls",order:-10,show(e){if(e.screen.composer.model()?.providerID!==Fe)return;const i=e.session.id;if(!i||n.signal.aborted)return;if(e.session.server?.connected===!1){const q=y.get(i);return q&&W(i,q),{icon:"brain",label:"ACP · Offline"}}Se(e.session);const[u]=g.untrack(()=>A(i)),o=u(),v=o?.mode??"auto",l=!!(o?.cooldownUntil&&o.cooldownUntil>Date.now());let p=`ACP · ${ae[v]}`,C;const f=O(o);f?(p=`ACP · ${f}`,o?.phase==="waiting"&&(o.waitMs??0)>=2e4&&(C="warning")):l?(p="ACP · Cooldown",C="warning"):o?.lastError?(p=`ACP · ${ae[v]} · Error`,C="danger"):o?.connected&&(p=`ACP · ${ae[v]} · Connected`,C="success");const $=o?.contextUsed!=null&&o.contextSize?` · ${Math.round(100*o.contextUsed/o.contextSize)}%`:"";return{icon:"brain",label:p+$,title:`Antigravity ${p}${$}`,tone:C}},menu:e=>Me(e)});const oe=()=>{const e=n.sessions.current();if(!e)return;const t=e.directory??e.location?.directory;return{sessionID:e.id,directory:t,running:e.server?.data?.session?.status?.(e.id)==="running"}};n.add(H.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",description:Ne,section:"session",slash:{name:"agy-reset"},run:async()=>{const e=oe();if(!e)return;if(e.running||O(A(e.sessionID)[0]())){n.toast.show({title:"Wait for the turn to finish or stop it first.",variant:"default"});return}const t=U(e.sessionID);try{const i=await w().resetSession({sessionID:e.sessionID},j(e.directory));G(e.sessionID,i,t),n.toast.show({title:"Antigravity ACP session reset",description:Ce,variant:"success"})}catch{n.toast.show({title:"ACP reset unavailable",description:"Wait until idle, then try /agy-reset again.",variant:"error"})}}})),n.add(H.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},run:async()=>{const e=oe(),t=await w().reloadModels({},j(e?.directory));e&&E(e.sessionID,e.directory),n.toast.show({title:"Antigravity models refreshed",description:`${t.modelCount} models available`,variant:"success"})}}));const K=()=>{n.signal.removeEventListener?.("abort",K);for(const[e,t]of y)W(e,t);N.clear(),J.clear(),R.clear()};return n.signal.addEventListener?.("abort",K,{once:!0}),K}});r.delegateEvents(["click"]);exports.default=Ye;
