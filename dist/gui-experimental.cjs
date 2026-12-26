"use strict";Object.defineProperties(exports,{__esModule:{value:!0},[Symbol.toStringTag]:{value:"Module"}});const n=require("solid-js/web"),d=require("solid-js"),T=require("@opencode/plugin/gui"),me=require("@opencode/plugin/rpc"),F={type:"object",properties:{sessionID:{type:"string"}},required:["sessionID"],additionalProperties:!1},I={type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:["auto","accept-edits","default","plan"]},starting:{type:"boolean"},acpSessionId:{anyOf:[{type:"string"},{type:"null"}]},connected:{type:"boolean"},busy:{type:"boolean"},phase:{anyOf:[{type:"string",enum:["preparing","waiting","started"]},{type:"null"}]},waitMs:{anyOf:[{type:"number",minimum:0},{type:"null"}]},firstUpdateMs:{anyOf:[{type:"number",minimum:0},{type:"null"}]},contextUsed:{type:"integer",minimum:0},contextSize:{type:"integer",minimum:1},modelCount:{type:"number"},relayedToolCount:{type:"number"},lastError:{anyOf:[{type:"string"},{type:"null"}]}},required:["sessionID","mode","starting","acpSessionId","connected","busy","phase","waitMs","firstUpdateMs","modelCount","relayedToolCount","lastError"],additionalProperties:!1},ve={unavailable:{type:"object",properties:{},additionalProperties:!1}},he=me.Rpc.define({id:"antigravity-acp",methods:{getState:{input:F,output:I},setMode:{input:{type:"object",properties:{sessionID:{type:"string"},mode:{type:"string",enum:["auto","accept-edits","default","plan"]}},required:["sessionID","mode"],additionalProperties:!1},output:I},resetSession:{input:F,output:I,errors:ve},warmSession:{input:{type:"object",properties:{sessionID:{type:"string"}},additionalProperties:!1},output:I},reloadModels:{input:{type:"object",properties:{},additionalProperties:!1},output:{type:"object",properties:{modelCount:{type:"number"}},required:["modelCount"],additionalProperties:!1}}},events:{stateChanged:{schema:F}}});var xe=n.template("<p class=agy-hint>First activity: <!>s after dispatch."),Ce=n.template("<div class=agy-pop><div class=agy-status><div class=agy-status-main><span class=agy-dot aria-hidden=true></span><span class=agy-status-text></span></div><div class=agy-meta-chips><span class=agy-chip></span></div></div><p class=agy-hint>Use /agy-reset after the turn finishes, or stop it first. The next prompt starts a fresh ACP session from OpenCode history, including visible tool results and attachments. The transcript stays intact. Historical calls are not executed again. Private reasoning is excluded.</p><div class=agy-sec><div class=agy-sec-head><span class=agy-sec-title>Approval mode</span></div><div role=group class=agy-mode-grid></div><p class=agy-hint></p></div><div class=agy-actions>"),Se=n.template("<div role=alert class=agy-alert><span class=agy-alert-icon aria-hidden=true></span><span class=agy-alert-body>"),we=n.template("<span class=agy-check-icon aria-hidden=true>"),ke=n.template("<button type=button class=agy-seg-btn><span>");const Ae="antigravity-acp",ne="The next prompt starts a fresh ACP session from OpenCode history, including visible tool results and attachments. The transcript stays intact. Historical calls are not executed again. Private reasoning is excluded.",$e=`Use /agy-reset after the turn finishes, or stop it first. ${ne}`;function $(r){if(r?.phase==="preparing")return"Preparing";if(r?.phase==="waiting")return r.waitMs==null?"Waiting":`Waiting · ${Math.floor(r.waitMs/1e3)}s+`;if(r?.phase==="started"||r?.busy)return"Running";if(r?.starting)return"Starting…"}const J={auto:"Auto","accept-edits":"Accept edits",default:"Ask",plan:"Plan"},N=[{id:"auto",label:"Auto",detail:"AGY may still ask for permission in Auto mode."},{id:"accept-edits",label:"Accept edits",detail:"Approves file edits; prompts before shell commands."},{id:"default",label:"Ask",detail:"Prompts before file edits and shell commands."},{id:"plan",label:"Plan",detail:"Creates a plan before executing changes."}];function re(r){if(r instanceof Error)return r.message;if(typeof r=="string")return r;try{const h=JSON.stringify(r);return h===void 0?String(r):h}catch{return String(r)}}const Me=`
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
  overflow-wrap: anywhere;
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
  overflow-wrap: anywhere;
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
`,Pe=T.Plugin.define({setup(r){r.add(T.Style,Me);const h=()=>r.client.rpc(he),R=new Map,g=new Map,U=new Map,M=new Map,z=e=>{const t=(U.get(e)??0)+1;return U.set(e,t),t},w=e=>{let t=R.get(e);return t||(t=d.createSignal(void 0),R.set(e,t)),t},O=e=>({...e?{location:{directory:e}}:{},signal:r.signal}),L=(e,t,a)=>{if(!g.get(e)||r.signal.aborted||t.sessionID!==e||a<(M.get(e)??0))return;M.set(e,a);const[,c]=w(e);c(t)},P=(e,t)=>{const a=g.get(e);!a||a.directory!==t||r.signal.aborted||a.dirty||(a.fallback=!0,a.dirty=!0,clearTimeout(a.timer),a.reading||queueMicrotask(()=>D(e,a)))},D=async(e,t)=>{if(g.get(e)!==t||r.signal.aborted)return;t.dirty=!1,t.reading=!0,t.timer=void 0;const a=z(e);try{const u=await h().getState({sessionID:e},{location:{directory:t.directory},signal:t.controller.signal});!t.dirty&&g.get(e)===t&&L(e,u,a)}catch{g.get(e)===t&&a>=(M.get(e)??0)&&w(e)[1](void 0)}finally{if(t.reading=!1,g.get(e)!==t||r.signal.aborted)return;const u=d.untrack(w(e)[0]);t.dirty?t.timer=setTimeout(()=>D(e,t),100):(!u||t.running||$(u))&&t.fallback&&(t.fallback=!1,t.timer=setTimeout(()=>D(e,t),5e3))}};function j(e,t){g.get(e)===t&&(g.delete(e),t.controller.abort(),clearTimeout(t.timer),t.off?.(),M.set(e,z(e)),w(e)[1](void 0))}function ae(e){const{id:t,directory:a}=e,u=r.client,v=e.server?.data?.session?.status?.(t)==="running";let s=g.get(t);if(!s||s.directory!==a||s.client!==u){s&&j(t,s),s={directory:a,client:u,running:v,refs:0,reading:!1,dirty:!1,fallback:!0,controller:new AbortController},g.set(t,s);const y=h(),b=()=>{g.get(t)===s&&P(t,a)};try{s.off=y.events?.on?.("stateChanged",l=>{l?.location?.directory===a&&l.data?.sessionID===t&&b()})}catch{}y.warmSession({sessionID:t},{location:{directory:a},signal:s.controller.signal}).then(b,b),b()}else s.running!==v&&(s.running=v,P(t,a));const p=s;p.refs++,d.onCleanup(()=>{p.refs--,queueMicrotask(()=>{p.refs||j(t,p)})})}function ie(e){const t=d.createUniqueId(),[a,u]=d.createSignal(null),[c,v]=d.createSignal(!1),[s,p]=d.createSignal(null),y=()=>e.session.id,b=()=>e.session.directory,l=()=>w(y())[0](),Y=()=>!l()||!!$(l())||a()!==null||e.session.server?.data?.session?.status?.(y())==="running";d.createEffect(()=>{const i=y(),o=b();d.untrack(()=>P(i,o))});const G=()=>l()?.mode??"auto",se=()=>N.find(i=>i.id===G())??N[0],oe=()=>{const i=l();return $(i)?"busy":i?.lastError?"error":i?.connected?"connected":"idle"},le=()=>{const i=l(),o=$(i);return o||(i?.lastError?"Error":i?.connected?"Connected":"Standby")},de=()=>{const i=s();if(i)return{tone:"danger",text:i};const o=l();if(o?.lastError)return{tone:"danger",text:o.lastError}},ce=()=>{const i=l()?.relayedToolCount;return i?`Code Mode (${i})`:"Code Mode"},ge=async i=>{if(Y()||G()===i)return;const o=y(),S=b();p(null),u(i);const q=z(o);try{const _=await h().setMode({sessionID:o,mode:i},O(S));L(o,_,q)}catch(_){p(re(_))}finally{u(null)}},ue=async()=>{if(c())return;const i=y(),o=b();p(null),v(!0);try{const S=await h().reloadModels({},O(o));P(i,o),r.toast.show({title:"Antigravity models refreshed",description:`${S.modelCount} models available`,variant:"success"})}catch(S){p(re(S))}finally{v(!1)}},K=`${t}-mode`,Q=`${t}-mode-hint`;return(()=>{var i=Ce(),o=i.firstChild,S=o.firstChild,q=S.firstChild,_=q.nextSibling,pe=S.nextSibling,fe=pe.firstChild,X=o.nextSibling,W=X.nextSibling,Z=W.firstChild,ye=Z.firstChild,B=Z.nextSibling,ee=B.nextSibling,be=W.nextSibling;return n.insert(_,le),n.insert(fe,ce),n.insert(i,n.createComponent(d.Show,{get when(){return l()?.firstUpdateMs!=null},get children(){var f=xe(),x=f.firstChild,k=x.nextSibling;return k.nextSibling,n.insert(f,()=>((l()?.firstUpdateMs??0)/1e3).toFixed(1),k),f}}),X),n.insert(i,n.createComponent(d.Show,{get when(){return de()},children:f=>(()=>{var x=Se(),k=x.firstChild,C=k.nextSibling;return n.insert(k,n.createComponent(r.ui.Icon,{get name(){return f().tone==="warning"?"warning":"circle-exclamation"},size:"small"})),n.insert(C,()=>f().text),n.effect(A=>{var m=f().tone,E=f().text;return m!==A.e&&n.setAttribute(x,"data-tone",A.e=m),E!==A.t&&n.setAttribute(x,"title",A.t=E),A},{e:void 0,t:void 0}),x})()}),W),n.setAttribute(ye,"id",K),n.setAttribute(B,"aria-labelledby",K),n.insert(B,n.createComponent(d.For,{each:N,children:f=>{const x=()=>G()===f.id,k=()=>a()===f.id;return(()=>{var C=ke(),A=C.firstChild;return C.$$click=()=>{ge(f.id)},n.setAttribute(C,"aria-describedby",Q),n.insert(A,()=>f.label),n.insert(C,n.createComponent(d.Show,{get when(){return!k()},get fallback(){return n.createComponent(r.ui.Loader,{size:"small"})},get children(){return n.createComponent(d.Show,{get when(){return x()},get children(){var m=we();return n.insert(m,n.createComponent(r.ui.Icon,{name:"check-small",size:"small"})),m}})}}),null),n.effect(m=>{var E=x(),te=Y();return E!==m.e&&n.setAttribute(C,"aria-pressed",m.e=E),te!==m.t&&(C.disabled=m.t=te),m},{e:void 0,t:void 0}),C})()}})),n.setAttribute(ee,"id",Q),n.insert(ee,()=>se().detail),n.insert(be,n.createComponent(r.ui.Button,{size:"small",variant:"neutral",icon:"refresh",get busy(){return c()},class:"agy-action-btn",onClick:()=>{ue()},get children(){return`Models (${l()?.modelCount??9})`}})),n.effect(()=>n.setAttribute(q,"data-state",oe())),i})()}r.add(T.ComposerPill,{id:"controls",order:-10,show(e){if(e.screen.composer.model()?.providerID!==Ae)return;const a=e.session.id;if(!a||r.signal.aborted)return;if(e.session.server?.connected===!1){const l=g.get(a);return l&&j(a,l),{icon:"brain",label:"ACP · Offline"}}ae(e.session);const[u]=d.untrack(()=>w(a)),c=u(),v=c?.mode??"auto";let s=`ACP · ${J[v]}`,p;const y=$(c);y?s=`ACP · ${y}`:c?.lastError?(s=`ACP · ${J[v]} · Error`,p="danger"):c?.connected&&(s=`ACP · ${J[v]} · Connected`,p="success");const b=c?.contextUsed!=null&&c.contextSize?` · ${Math.round(100*c.contextUsed/c.contextSize)}%`:"";return{icon:"brain",label:s+b,title:`Antigravity ${s}${b}`,tone:p}},menu:e=>ie(e)});const V=()=>{const e=r.sessions.current();if(!e)return;const t=e.directory??e.location?.directory;return{sessionID:e.id,directory:t,running:e.server?.data?.session?.status?.(e.id)==="running"}};r.add(T.Command,()=>({id:"reset",title:"Antigravity ACP: Reset Session",description:$e,section:"session",slash:{name:"agy-reset"},run:async()=>{const e=V();if(!e)return;if(e.running||$(w(e.sessionID)[0]())){r.toast.show({title:"Wait for the turn to finish or stop it first.",variant:"default"});return}const t=z(e.sessionID);try{const a=await h().resetSession({sessionID:e.sessionID},O(e.directory));L(e.sessionID,a,t),r.toast.show({title:"Antigravity ACP session reset",description:ne,variant:"success"})}catch{r.toast.show({title:"ACP reset unavailable",description:"Wait until idle, then try /agy-reset again.",variant:"error"})}}})),r.add(T.Command,()=>({id:"reload",title:"Antigravity ACP: Reload Models",section:"model",slash:{name:"agy-reload"},run:async()=>{const e=V(),t=await h().reloadModels({},O(e?.directory));e&&P(e.sessionID,e.directory),r.toast.show({title:"Antigravity models refreshed",description:`${t.modelCount} models available`,variant:"success"})}}));const H=()=>{r.signal.removeEventListener?.("abort",H);for(const[e,t]of g)j(e,t);R.clear(),U.clear(),M.clear()};return r.signal.addEventListener?.("abort",H,{once:!0}),H}});n.delegateEvents(["click"]);exports.default=Pe;
