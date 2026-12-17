const express=require("express"),cors=require("cors"),axios=require("axios"),speakeasy=require("speakeasy"),fs=require("fs"),path=require("path"),app=express(),PORT=process.env.PORT||3001;
const nanaLogic=require("./nanaLogic.js");
const{computeCandleConfluence,projectNextCandle,projectSessionCandles}=require("./candleConfluence.js");
app.use(cors({origin:"*"})),app.use(express.json({limit:"10mb"})),app.use(express.static(__dirname));

const SESSION={jwtToken:"",refreshToken:"",feedToken:"",apiKey:"",clientCode:"",expiresAt:0};
function isAuthenticated(){return SESSION.jwtToken&&Date.now()<SESSION.expiresAt}
function log(e,t="INFO"){const a=(new Date).toLocaleTimeString("en-IN",{hour:"2-digit",minute:"2-digit",second:"2-digit"});console.log(`[${a}] [${t}] ${e}`)}

// ─── SHARED INSTRUMENT MASTER LOADER (prevents duplicate parallel downloads) ───
// Multiple routes need SESSION._instruments; previously each had its own independent
// check-then-download, causing many redundant simultaneous downloads when several
// requests arrived at once with a cold/stale cache. This lock ensures only one
// download happens at a time — concurrent callers wait for the same in-flight request.
let _instrLoadPromise = null;
async function ensureInstruments(reason) {
  if (SESSION._instruments && Date.now() - (SESSION._instrFetchTime || 0) <= 14400000) {
    return SESSION._instruments;
  }
  if (_instrLoadPromise) {
    return _instrLoadPromise; // another call is already downloading — wait for it
  }
  _instrLoadPromise = (async () => {
    try {
      log(`Downloading NFO instrument master${reason ? " for " + reason : ""}...`, "INFO");
      const r = await axios.get("https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json", {timeout:30000});
      SESSION._instruments = r.data;
      SESSION._instrFetchTime = Date.now();
      return SESSION._instruments;
    } finally {
      _instrLoadPromise = null;
    }
  })();
  return _instrLoadPromise;
}

// ═══════════════════════════════════════════════════════
// UPGRADE 1: MARKET HOURS GATE
// ═══════════════════════════════════════════════════════
function isMarketOpen(){
  const n=new Date(new Date().toLocaleString("en-US",{timeZone:"Asia/Kolkata"}));
  const d=n.getDay();
  if(d===0||d===6)return false;
  const mins=n.getHours()*60+n.getMinutes();
  return mins>=9*60+15&&mins<=15*60+30;
}
function isPreMarket(){
  const n=new Date(new Date().toLocaleString("en-US",{timeZone:"Asia/Kolkata"}));
  const d=n.getDay();
  if(d===0||d===6)return false;
  const mins=n.getHours()*60+n.getMinutes();
  return mins>=9*60&&mins<9*60+15;
}
function marketStatus(){
  const n=new Date(new Date().toLocaleString("en-US",{timeZone:"Asia/Kolkata"}));
  const d=n.getDay();
  const mins=n.getHours()*60+n.getMinutes();
  if(isMarketOpen())return{open:true,label:"MARKET OPEN",code:"OPEN"};
  if(isPreMarket())return{open:false,label:"PRE-MARKET",code:"PRE"};
  if(d===0||d===6)return{open:false,label:"WEEKEND",code:"WEEKEND"};
  if(mins>15*60+30)return{open:false,label:"MARKET CLOSED",code:"CLOSED"};
  return{open:false,label:"BEFORE MARKET",code:"BEFORE"};
}

// ═══════════════════════════════════════════════════════
// UPGRADE 2: EXPIRY WEEK DETECTION (replaces old isIndexExpiryDay)
// ═══════════════════════════════════════════════════════
function getExpiryWeekInfo(symbol){
  // symbol optional — used to distinguish NIFTY weekly vs monthly/stock
  const sym=(symbol||"").toUpperCase();
  const now=new Date(new Date().toLocaleString("en-US",{timeZone:"Asia/Kolkata"}));
  now.setHours(0,0,0,0);
  const year=now.getFullYear(),month=now.getMonth();
  const todayDay=now.getDay(); // 0=Sun,1=Mon,2=Tue,3=Wed,4=Thu,5=Fri,6=Sat

  // ── Helper: last weekday of month ──────────────────────────
  function lastWeekdayOfMonth(targetDay){
    // targetDay: 0=Sun … 6=Sat
    const lastDay=new Date(year,month+1,0);
    const diff=lastDay.getDay()>=targetDay
      ?lastDay.getDay()-targetDay
      :lastDay.getDay()+7-targetDay;
    const d=new Date(lastDay);
    d.setDate(lastDay.getDate()-diff);
    d.setHours(0,0,0,0);
    return d;
  }

  // ── Next Tuesday (for NIFTY weekly) ───────────────────────
  function nextTuesday(){
    const d=new Date(now);
    const daysUntil=(2-todayDay+7)%7||7; // 0 means today is Tuesday
    d.setDate(now.getDate()+daysUntil);
    d.setHours(0,0,0,0);
    return d;
  }

  // ── NIFTY: weekly every Tuesday, monthly = last Tuesday ────
  // ── BANKNIFTY / FINNIFTY / MIDCPNIFTY: monthly = last Tuesday, NO weekly ──
  // ── Stocks: monthly = last Tuesday, NO weekly ─────────────
  // ── BSE SENSEX: weekly every Thursday ─────────────────────

  const isNiftyWeekly = sym==="NIFTY";
  const isBSE = sym==="SENSEX"||sym==="BANKEX";

  let expiryDate, expiryType;

  if(isBSE){
    // BSE: next Thursday
    const daysUntilThu=(4-todayDay+7)%7||7;
    expiryDate=new Date(now);
    expiryDate.setDate(now.getDate()+daysUntilThu);
    expiryDate.setHours(0,0,0,0);
    expiryType="BSE_WEEKLY";
  } else if(isNiftyWeekly){
    // NIFTY: next Tuesday (weekly)
    const lastTueOfMonth=lastWeekdayOfMonth(2);
    const daysToMonthly=Math.round((lastTueOfMonth-now)/86400000);
    if(todayDay===2&&daysToMonthly===0){
      // Today is last Tuesday = monthly expiry
      expiryDate=now;
      expiryType="NIFTY_MONTHLY";
    } else {
      // Next Tuesday = weekly expiry
      expiryDate=todayDay===2?now:nextTuesday();
      expiryType="NIFTY_WEEKLY";
    }
  } else {
    // BANKNIFTY, FINNIFTY, MIDCPNIFTY: monthly, current month till expiry day
    // Stocks: monthly, but roll to NEXT month 5 days before expiry (matches getExpiryType logic)
    const curMonthLastTue=lastWeekdayOfMonth(2);
    const dteToCurMonth=Math.round((curMonthLastTue-now)/86400000);
    const INDICES_LIST=["BANKNIFTY","FINNIFTY","MIDCPNIFTY"];
    const isIndexSym=INDICES_LIST.includes(sym);
    if(!isIndexSym && dteToCurMonth<=5){
      // Stock within 5 days of expiry — use NEXT month's last Tuesday instead
      const nextMonthDate=new Date(year,month+1,1);
      const nm=nextMonthDate.getMonth(),ny=nextMonthDate.getFullYear();
      const lastDayNext=new Date(ny,nm+1,0);
      const diffNext=lastDayNext.getDay()>=2?lastDayNext.getDay()-2:lastDayNext.getDay()+5;
      const d2=new Date(lastDayNext);
      d2.setDate(lastDayNext.getDate()-diffNext);
      d2.setHours(0,0,0,0);
      expiryDate=d2;
    } else {
      expiryDate=curMonthLastTue;
    }
    expiryType="NSE_MONTHLY";
  }

  const daysToExpiry=Math.round((expiryDate-now)/86400000);
  const isExpiryDay=daysToExpiry===0&&(todayDay===2||todayDay===4);
  const isExpiryWeek=daysToExpiry>=0&&daysToExpiry<=4;
  const isBSEExpiryDay=todayDay===4; // BSE always Thursday

  // For NIFTY weekly: DTE is days to next Tuesday
  // For others: DTE is days to last Tuesday of month
  const niftyWeeklyDTE=isNiftyWeekly?(todayDay===2?0:(2-todayDay+7)%7):null;

  return{
    isNSEExpiryDay:isExpiryDay&&!isBSE,
    isNSEExpiryWeek:isExpiryWeek&&!isBSE,
    isBSEExpiryDay,
    isNiftyWeekly,
    expiryType,
    daysToNSEExpiry:daysToExpiry,
    niftyWeeklyDTE,         // NIFTY only — days to next Tuesday
    nseExpiryDate:expiryDate.toISOString().slice(0,10),
    thresholdMultiplier:isExpiryWeek?0.7:1.0,
    gammaWarning:isExpiryDay||isBSEExpiryDay,
    // Convenience flags
    isNiftyWeeklyExpiryDay:isNiftyWeekly&&todayDay===2,
    isBankNiftyExpiryDay:!isNiftyWeekly&&sym==="BANKNIFTY"&&isExpiryDay,
    isFinniftyExpiryDay:sym==="FINNIFTY"&&isExpiryDay,
    isMidcapExpiryDay:sym==="MIDCPNIFTY"&&isExpiryDay,
  };
}


// ═══════════════════════════════════════════════════════
// GAMMA BLAST DETECTION
// Conditions: near expiry + spot hugging ATM + high OI at ATM
// Based on real trade: Nifty 23350 CE at ₹22 → ₹33.50 on expiry day
// ═══════════════════════════════════════════════════════
function detectGammaBlast(oiData, expiryInfo, vixValue, isIndex) {
  if (!oiData) return { isGammaBlast: false };
  // Gamma blast is ONLY for Index options (NIFTY/BANKNIFTY/FINNIFTY/MIDCPNIFTY)
  // Stock options have monthly expiry only — no weekly gamma squeeze possible
  if (!isIndex) return { isGammaBlast: false, reason: 'Stock option — gamma blast not applicable' };

  // For NIFTY weekly: use niftyWeeklyDTE (days to next Tuesday)
  // For others: use daysToNSEExpiry (days to last Tuesday of month)
  const dte = expiryInfo.niftyWeeklyDTE !== null && expiryInfo.niftyWeeklyDTE !== undefined
    ? expiryInfo.niftyWeeklyDTE
    : expiryInfo.daysToNSEExpiry;
  const spotPrice = oiData.spotPrice || 0;
  const atmStrike = oiData.atmStrike || 0;
  const atmCeOI = oiData.atmCeOI || 0;
  const atmPeOI = oiData.atmPeOI || 0;
  const totalCeOI = oiData.totalCeOI || 1;
  const totalPeOI = oiData.totalPeOI || 1;

  if (!spotPrice || !atmStrike) return { isGammaBlast: false };

  // Condition 1: DTE must be 0, 1 or 2 (expiry day or expiry week last 2 days)
  const nearExpiry = dte >= 0 && dte <= 2;
  if (!nearExpiry) return { isGammaBlast: false, reason: `DTE ${dte} > 2` };

  // Condition 2: Spot within 0.5% of ATM strike (hugging the strike)
  const spotToATM = Math.abs(spotPrice - atmStrike) / spotPrice;
  const spotHuggingATM = spotToATM <= 0.008; // ~0.8% — Nifty strikes are 50pt wide

  // Condition 3: ATM OI concentration — ATM holds significant share of total OI
  const atmCeConcentration = atmCeOI / totalCeOI;
  const atmPeConcentration = atmPeOI / totalPeOI;
  const highATMConcentration = atmCeConcentration > 0.08 || atmPeConcentration > 0.08;

  // Condition 4: VIX not extreme (avoid gamma blast in panic)
  const vixOk = !vixValue || vixValue < 28;

  // Gamma blast score 0-100
  let score = 0;
  const reasons = [];

  if (dte === 0) { score += 40; reasons.push('Expiry day — max gamma ☢️'); }
  else if (dte === 1) { score += 25; reasons.push('1 day to expiry — high gamma'); }
  else if (dte === 2) { score += 15; reasons.push('2 days to expiry — elevated gamma'); }

  if (spotHuggingATM) {
    score += 30;
    reasons.push(`Spot ₹${spotPrice} hugging ATM ${atmStrike} (${(spotToATM*100).toFixed(2)}% gap)`);
  } else if (spotToATM <= 0.01) {
    score += 15;
    reasons.push(`Spot near ATM ${atmStrike} (${(spotToATM*100).toFixed(2)}% gap)`);
  }

  if (highATMConcentration) {
    score += 20;
    reasons.push(`High ATM OI concentration — CE:${(atmCeConcentration*100).toFixed(0)}% PE:${(atmPeConcentration*100).toFixed(0)}%`);
  }

  if (!vixOk) { score -= 20; reasons.push(`VIX ${vixValue} elevated — reduce size`); }

  // Direction bias
  let direction = 'NEUTRAL';
  let directionNote = '';
  if (spotPrice > atmStrike) {
    direction = 'CE';
    directionNote = 'Spot above ATM — CE gamma play';
  } else if (spotPrice < atmStrike) {
    direction = 'PE';
    directionNote = 'Spot below ATM — PE gamma play';
  } else {
    direction = 'BOTH';
    directionNote = 'Spot AT ATM — straddle gamma territory';
  }

  const isGammaBlast = score >= 45 && spotToATM <= 0.015 && nearExpiry; // relaxed: 1.5% gap ok, score 45+

  return {
    isGammaBlast,
    gammaScore: Math.min(100, score),
    dte,
    spotToATM: parseFloat((spotToATM*100).toFixed(3)),
    atmStrike,
    atmCeConcentration: parseFloat((atmCeConcentration*100).toFixed(1)),
    atmPeConcentration: parseFloat((atmPeConcentration*100).toFixed(1)),
    direction,
    directionNote,
    reasons,
    warning: dte === 0 ? '⚠️ EXPIRY DAY — theta kills after 1 PM, exit before 2:30 PM' :
             dte === 1 ? '⚠️ Pre-expiry — gamma building, exit same day' :
             '⚠️ Expiry week — watch closely',
    badge: isGammaBlast ? (score >= 80 ? '🔥 GAMMA BLAST' : '⚡ GAMMA SETUP') : null
  };
}

// ═══════════════════════════════════════════════════════
// UPGRADE 3: OI SNAPSHOT HISTORY
// ═══════════════════════════════════════════════════════
const OI_HISTORY={};
const OI_HISTORY_MAX=8;
const OI_HISTORY_FILE=path.join(__dirname,"oi_history.json");
// Per-strike OI snapshot cache (2026-09-19): Angel One's /quote FULL response for
// NFO options does NOT reliably include a real oiChange/netChangeOI field (confirmed
// against Angel's own documented response shape, which only shows opnInterest as an
// absolute snapshot -- no per-strike delta). The Ramesh/Suresh/Mahesh 8-case framework
// and Research tab both classify every strike using OI-direction + LTP-direction, so a
// missing/zero oiChange was silently biasing every read toward "OI down" cases whenever
// Angel didn't populate it -- this was the root cause of Research looking repetitive
// across different stocks. Fix: keep our own lightweight last-seen-OI snapshot per
// strike+type+symbol (in-memory, capped, no new API calls -- reuses the same /oi-analysis
// fetch that already happens) and compute the real change ourselves each time.
const STRIKE_OI_CACHE={};
const STRIKE_OI_CACHE_MAX_SYMBOLS=100;
// Pseudo-CVD cache (Step 4, 2026-10-28): accumulates (totBuyQuan - totSellQuan) from
// mode:FULL depth snapshots in runServerScan. Not true tick-level CVD — each scan cycle
// adds one depth snapshot delta. Keyed by symbolToken string. Resets each market day.
// Sufficient for 9:40 entry decision: rising cumulative = net buying pressure.
const CVD_CACHE={};
// Extended 2026-09-25 for the 16-scenario Ramesh/Suresh/Mahesh/Naresh template:
// now also tracks LTP per strike (previously only OI), and returns PERCENT
// change for both (the template's oi_chg%/ltp_chg% thresholds need percentages,
// not raw OI-count or rupee deltas). Same key, same cap, still zero new API calls.
function getStrikeCycleChange(symbol,strike,type,currentOI,currentLTP){
  const key=`${symbol}_${strike}_${type}`;
  const prev=STRIKE_OI_CACHE[key];
  STRIKE_OI_CACHE[key]={oi:currentOI,ltp:currentLTP,ts:Date.now()};
  const cacheKeys=Object.keys(STRIKE_OI_CACHE);
  if(cacheKeys.length>STRIKE_OI_CACHE_MAX_SYMBOLS*40){
    cacheKeys.sort((a,b)=>STRIKE_OI_CACHE[a].ts-STRIKE_OI_CACHE[b].ts).slice(0,cacheKeys.length-STRIKE_OI_CACHE_MAX_SYMBOLS*40).forEach(k=>delete STRIKE_OI_CACHE[k]);
  }
  if(!prev||typeof prev.oi!=="number")return{oiChangePct:null,ltpChangePct:null,oiChange:null}; // first sighting -- unknown, not zero
  const oiChangePct=prev.oi>0?((currentOI-prev.oi)/prev.oi*100):null;
  const ltpChangePct=prev.ltp>0?((currentLTP-prev.ltp)/prev.ltp*100):null;
  return{oiChangePct,ltpChangePct,oiChange:currentOI-prev.oi};
}
// Back-compat wrapper for any other caller still expecting the old raw-count signature
function getStrikeOIChange(symbol,strike,type,currentOI){
  const key=`${symbol}_${strike}_${type}`;
  const prev=STRIKE_OI_CACHE[key];
  if(!prev||typeof prev.oi!=="number")return null;
  return currentOI-prev.oi;
}
// Load OI history from disk on startup
function loadOIHistory(){
  try{
    if(fs.existsSync(OI_HISTORY_FILE)){
      const raw=JSON.parse(fs.readFileSync(OI_HISTORY_FILE,"utf8"));
      const cutoff=Date.now()-4*60*60*1000; // discard >4h old snaps
      Object.keys(raw).forEach(sym=>{
        const fresh=(raw[sym]||[]).filter(s=>s.ts&&s.ts>cutoff);
        if(fresh.length)OI_HISTORY[sym]=fresh.slice(-OI_HISTORY_MAX);
      });
      log(`OI history loaded — ${Object.keys(OI_HISTORY).length} symbols`,"OK");
    }
  }catch(e){log(`OI history load failed: ${e.message}`,"WARN");}
}
function saveOIHistory(){
  try{fs.writeFileSync(OI_HISTORY_FILE,JSON.stringify(OI_HISTORY),"utf8");}
  catch(e){log(`OI history save failed: ${e.message}`,"WARN");}
}
loadOIHistory();

function saveOISnapshot(symbol,oiData){
  if(!symbol||!oiData)return;
  if(!OI_HISTORY[symbol])OI_HISTORY[symbol]=[];
  OI_HISTORY[symbol].push({
    ts:Date.now(),
    time:Date.now(),
    t:new Date().toLocaleTimeString("en-IN",{hour:"2-digit",minute:"2-digit",timeZone:"Asia/Kolkata"}),
    atmStrike:oiData.atmStrike,
    totalCeOI:oiData.totalCeOI,
    totalPeOI:oiData.totalPeOI,
    pcr:oiData.pcr,
    maxPain:oiData.maxPain,
    oiRec:oiData.oiRecommendation,
    oiScore:oiData.oiScore,
    formula:oiData.dilipFormula
  });
  if(OI_HISTORY[symbol].length>OI_HISTORY_MAX)OI_HISTORY[symbol].shift();
  saveOIHistory();
}

function getOITrend(symbol){
  const snaps=OI_HISTORY[symbol];
  if(!snaps||snaps.length<2)return{trend:"INSUFFICIENT_DATA",snapCount:snaps?.length||0};
  const latest=snaps[snaps.length-1];
  const prev=snaps[snaps.length-2];
  const oldest=snaps[0];
  const ceChange=latest.totalCeOI-prev.totalCeOI;
  const peChange=latest.totalPeOI-prev.totalPeOI;
  const ceChangeLong=latest.totalCeOI-oldest.totalCeOI;
  const peChangeLong=latest.totalPeOI-oldest.totalPeOI;
  const ceTrend=ceChange>0?"BUILDING":ceChange<0?"UNWINDING":"STABLE";
  const peTrend=peChange>0?"BUILDING":peChange<0?"UNWINDING":"STABLE";
  const pcrTrend=latest.pcr>prev.pcr?"RISING":latest.pcr<prev.pcr?"FALLING":"FLAT";
  let trend="MIXED";
  if(ceTrend==="UNWINDING"&&peTrend==="BUILDING")trend="BULLISH_MOMENTUM";
  else if(ceTrend==="BUILDING"&&peTrend==="UNWINDING")trend="BEARISH_MOMENTUM";
  else if(ceTrend==="BUILDING"&&peTrend==="BUILDING")trend="BOTH_ADDING_TRAPPED";
  else if(ceTrend==="UNWINDING"&&peTrend==="UNWINDING")trend="BOTH_RUNNING_UNCERTAIN";
  return{
    trend,ceTrend,peTrend,
    ceChange,peChange,ceChangeLong,peChangeLong,
    pcrTrend,
    rameshTrend:ceTrend==="BUILDING"?"Ramesh adding ceiling 🧱":ceTrend==="UNWINDING"?"Ramesh running 🏃":"Ramesh stable",
    sureshTrend:peTrend==="BUILDING"?"Suresh adding floor 🧱":peTrend==="UNWINDING"?"Suresh running 🏃":"Suresh stable",
    snapCount:snaps.length,
    firstSnap:snaps[0].t,
    lastSnap:latest.t,
    history:snaps.map(s=>({t:s.t,ceOI:s.totalCeOI,peOI:s.totalPeOI,pcr:s.pcr,formula:s.formula}))
  };
}

// ═══════════════════════════════════════════════════════
// UPGRADE 4: SIGNAL LOG
// ═══════════════════════════════════════════════════════
const SIGNAL_LOG=[];
const SIGNAL_LOG_MAX=200;
const SIGNAL_LOG_FILE=path.join(__dirname,"signal_log.json");

// Load signal log from disk on startup
function loadSignalLogFromDisk(){
  try{
    if(fs.existsSync(SIGNAL_LOG_FILE)){
      const data=JSON.parse(fs.readFileSync(SIGNAL_LOG_FILE,"utf8"));
      if(Array.isArray(data)){
        data.slice(0,SIGNAL_LOG_MAX).forEach(e=>SIGNAL_LOG.push(e));
        log(`Signal log restored: ${SIGNAL_LOG.length} entries from disk`,"OK");
      }
    }
  }catch(e){log("Signal log load failed: "+e.message,"WARN");}
}

// Save signal log to disk
function saveSignalLogToDisk(){
  try{
    fs.writeFileSync(SIGNAL_LOG_FILE,JSON.stringify(SIGNAL_LOG.slice(0,SIGNAL_LOG_MAX)),"utf8");
  }catch(e){log("Signal log save failed: "+e.message,"WARN");}
}


function logSignal(sym,type,score,verdict,ltp,breakdown){
  const entry={
    id:Date.now(),
    time:new Date().toLocaleTimeString("en-IN",{hour:"2-digit",minute:"2-digit"}),
    date:new Date().toLocaleDateString("en-IN"),
    sym,type,score,verdict,
    entryPrice:ltp||null,
    topReason:breakdown?Object.entries(breakdown)
      .filter(([,v])=>v.earned>0)
      .sort((a,b)=>b[1].earned-a[1].earned)[0]?.[1]?.note||"":"",
    outcome:null,
    exitPrice:null,
    pnl:null
  };
  SIGNAL_LOG.unshift(entry);
  if(SIGNAL_LOG.length>SIGNAL_LOG_MAX)SIGNAL_LOG.pop();
  // Persist to disk asynchronously
  setImmediate(saveSignalLogToDisk);
  return entry.id;
}

const ANGEL_API="https://apiconnect.angelbroking.com";

function generateTOTP(e){if(!e||e.trim().length<16)return"";try{const t=e.trim().replace(/\s+/g,"").toUpperCase();return speakeasy.totp({secret:t,encoding:"base32",digits:6,step:30,time:Math.floor(Date.now()/1e3)})}catch(e){return log(`TOTP generation failed: ${e.message}`,"WARN"),""}}
function getHeaders(e=!1){const t={"Content-Type":"application/json",Accept:"application/json","X-UserType":"USER","X-SourceID":"WEB","X-ClientLocalIP":"127.0.0.1","X-ClientPublicIP":"127.0.0.1","X-MACAddress":"00:11:22:33:44:55","X-PrivateKey":SESSION.apiKey||""};return e&&SESSION.jwtToken&&(t.Authorization=`Bearer ${SESSION.jwtToken}`),t}

let _lastRefreshAttempt=0,_refreshInProgress=!1;
async function refreshToken(){if(!SESSION.refreshToken||!SESSION.apiKey||!SESSION.clientCode)return!1;const e=Date.now();if(_refreshInProgress)return!1;if(e-_lastRefreshAttempt<3e4)return log("Token refresh skipped — cooldown active","INFO"),!1;_refreshInProgress=!0,_lastRefreshAttempt=e;try{log("Refreshing expired Angel One token...","INFO");const e=await axios.post(`${ANGEL_API}/rest/auth/angelbroking/jwt/v1/generateTokens`,{refreshToken:SESSION.refreshToken},{headers:getHeaders(!1),timeout:15e3});return e.data?.status&&e.data?.data?.jwtToken?(SESSION.jwtToken=e.data.data.jwtToken,SESSION.refreshToken=e.data.data.refreshToken||SESSION.refreshToken,SESSION.expiresAt=Date.now()+288e5,log("Token refreshed successfully","OK"),_refreshInProgress=!1,!0):(_refreshInProgress=!1,!1)}catch(e){return log(`Token refresh failed: ${e.message}`,"WARN"),_refreshInProgress=!1,!1}}

async function angelRequest(e,t,a,s={}){try{const n={headers:getHeaders(!0),timeout:2e4,...s};return"GET"===e?await axios.get(t,n):await axios.post(t,a,n)}catch(n){const o=n.response?.status;if(401===o&&SESSION.refreshToken){if(await refreshToken()){const n={headers:getHeaders(!0),timeout:2e4,...s};return"GET"===e?await axios.get(t,n):await axios.post(t,a,n)}}throw 403===o&&await new Promise(e=>setTimeout(e,2e3)),n}}

// ═══════════════════════════════════════════════════════
// UPGRADE 5: NEW ROUTES
// ═══════════════════════════════════════════════════════

// GET /market-status
app.get("/market-status",(req,res)=>{
  const ms=marketStatus();
  const exp=getExpiryWeekInfo("NIFTY");// NIFTY is most active — use for market status
  res.json({
    ...ms,
    expiry:exp,
    serverTime:new Date().toLocaleTimeString("en-IN",{timeZone:"Asia/Kolkata"}),
    note:exp.gammaWarning?"⚠️ Expiry day — gamma risk high, reduce position size":
         exp.isNSEExpiryWeek?`⚠️ NSE expiry week (${exp.daysToNSEExpiry}d to expiry) — OI thresholds tighter`:
         "Normal trading day"
  });
});

// GET /oi-history/:symbol
app.get("/oi-history/:symbol",(req,res)=>{
  const sym=req.params.symbol.toUpperCase();
  const trend=getOITrend(sym);
  res.json({status:true,symbol:sym,...trend});
});

// GET /oi-history (all symbols)
app.get("/oi-history",(req,res)=>{
  const result={};
  Object.keys(OI_HISTORY).forEach(sym=>{result[sym]=getOITrend(sym)});
  res.json({status:true,symbols:Object.keys(OI_HISTORY),data:result});
});

// GET /signal-log
app.get("/signal-log",(req,res)=>{
  const limit=parseInt(req.query.limit)||50;
  const sym=req.query.sym?.toUpperCase();
  const filtered=sym?SIGNAL_LOG.filter(s=>s.sym===sym):SIGNAL_LOG;
  const stats={
    total:filtered.length,
    wins:filtered.filter(s=>s.outcome==="WIN").length,
    losses:filtered.filter(s=>s.outcome==="LOSS").length,
    pending:filtered.filter(s=>s.outcome===null).length,
    winRate:filtered.filter(s=>s.outcome!==null).length>0?
      Math.round(filtered.filter(s=>s.outcome==="WIN").length/
      filtered.filter(s=>s.outcome!==null).length*100)+"%":"N/A"
  };
  res.json({status:true,stats,signals:filtered.slice(0,limit)});
});

// POST /signal-outcome — mark win/loss
app.post("/signal-outcome",(req,res)=>{
  const{id,outcome,exitPrice}=req.body;
  if(!id||!outcome)return res.status(400).json({status:false,message:"id and outcome required"});
  const entry=SIGNAL_LOG.find(s=>s.id===id);
  if(!entry)return res.status(404).json({status:false,message:"Signal not found"});
  entry.outcome=outcome.toUpperCase();
  entry.exitPrice=exitPrice||null;
  if(entry.entryPrice&&exitPrice){
    entry.pnl=outcome.toUpperCase()==="WIN"?
      Math.abs(exitPrice-entry.entryPrice):
      -Math.abs(exitPrice-entry.entryPrice);
  }
  saveSignalLogToDisk();
  log(`Signal outcome: ${entry.sym} ${entry.type} → ${entry.outcome}`,"INFO");
  res.json({status:true,entry});
});

// ─── EXISTING ROUTES (unchanged) ───────────────────────────

// Min-confidence threshold for the server-side scan loop (runServerScan), kept in
// sync with the app's own "Min Confidence %" setting (cfgMinConf in index.html) so
// both use whatever the user has actually set there, not a hardcoded number.
// Defaults to 60 to match cfgMinConf's own default until the app sends its real
// value (right after load, and on every change).
let MIN_CONFIDENCE = 75; // 11-signal system entry gate: STRONG only ≥75/100 (2026-11-05)

// ── TELEGRAM ALERTS ──────────────────────────────────────────────────────────
const TG_TOKEN = process.env.TELEGRAM_TOKEN;
const TG_CHAT  = process.env.CHAT_ID;
const TG_GROUP = process.env.TG_GROUP; // DiLiPs Research Lab group — set in Render env
const TG_SENT  = new Map(); // sym+type → {ts, verdict}, debounce 5 min
let TG_ENABLED = true; // toggled by /set-tg-enabled from app UI
const TG_LOG   = []; // recent TG activity, capped at 50 entries
function tgLogPush(entry) {
  TG_LOG.unshift({ ts: Date.now(), ...entry });
  if (TG_LOG.length > 50) TG_LOG.length = 50;
}
async function sendTelegram(text, meta = {}) {
  if (!TG_TOKEN || !TG_ENABLED) return;
  const targets = [TG_CHAT, TG_GROUP].filter(Boolean);
  let ok = true, lastErr;
  for (const chat_id of targets) {
    try {
      await axios.post(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`,
        { chat_id, text, parse_mode: "HTML" }, { timeout: 8000 });
    } catch(e) {
      log(`Telegram error (${chat_id}): ${e.message}`, "WARN");
      ok = false; lastErr = e.message;
    }
  }
  tgLogPush(ok ? { ok: true, ...meta } : { ok: false, error: lastErr, ...meta });
}
function tgAlert(sym, type, score, verdict, spot, g) {
  const key = `${sym}_${type}`;
  const now = Date.now();
  const prev = TG_SENT.get(key);
  // fire immediately if verdict improved (WEAK→MODERATE, MODERATE→STRONG)
  const rank = {STRONG: 3, MODERATE: 2, WEAK: 1, AVOID: 0, TRAP: 0};
  const upgraded = prev && (rank[verdict] || 0) > (rank[prev.verdict] || 0);
  if (prev && !upgraded && now - prev.ts < 5 * 60 * 1000) return; // 5-min debounce
  TG_SENT.set(key, {ts: now, verdict});

  const isCE = type === "CE";
  const icon = verdict === "STRONG" ? (isCE ? "🟢" : "🔴") : "🟡";
  const atm     = g?.atmStrike || "";
  const atmRow  = g?.oiChain?.find(r => r.isATM) || g?.oiChain?.find(r => Number(r.strike) === Number(atm));
  const optLtp  = isCE ? (atmRow?.CE_ltp || null) : (atmRow?.PE_ltp || null);
  const lot     = (g?.lot > 1 ? g.lot : null) || (g?.lotSize > 1 ? g.lotSize : null) || "";
  const capital = (optLtp && lot) ? `₹${Math.round(optLtp * lot).toLocaleString("en-IN")}` : null;
  const stop    = g?.suggestedStop || null;
  const tgt     = g?.suggestedTarget || null;
  const pcr     = g?.pcr || null;
  const mp      = g?.maxPain || null;
  const ceWall  = g?.ceWalls?.[0]?.strike || null;
  const peFloor = g?.peFloors?.[0]?.strike || null;

  // 11-signal breakdown fields
  const bd       = g?.breakdown || {};
  const vixVal   = g?.vixValue ? parseFloat(g.vixValue).toFixed(1) : null;
  const vixReg   = g?.vixRegime || null;
  const cprPos   = g?.cpr?.position || null;
  const fbBias   = g?.futuresBasis?.basis != null ? `₹${g.futuresBasis.basis}(${g.futuresBasis.bias})` : null;
  const cvdBias  = g?.pseudoCvd?.bias || null;
  const chochDet = g?.choch?.detected || false;
  const chochDir = g?.choch?.direction || null;
  const aboveVwap= g?.aboveVwap;
  const rvol     = g?.volRatio ? parseFloat(g.volRatio).toFixed(1) : null;
  const orbNote  = bd?.orbSignal?.note || null;

  // Pre-market category total (35 max)
  const preMktEarned = (bd?.oiWalls?.earned||0)+(bd?.pcr?.earned||0)+(bd?.vixSignal?.earned||0)+(bd?.cprSignal?.earned||0)+(bd?.futuresBasisSignal?.earned||0);
  // Live category total (50 max)
  const liveEarned = (bd?.vwapSignal?.earned||0)+(bd?.volumeRvol?.earned||0)+(bd?.chochSignal?.earned||0)+(bd?.oiChangeSignal?.earned||0)+(bd?.cvdSignal?.earned||0);

  // Top 2 reason labels from breakdown
  const SIGNAL_LABELS = {
    oiWalls:            isCE ? "OI wall support" : "OI wall resistance",
    pcr:                isCE ? "PCR bullish" : "PCR bearish",
    vixSignal:          "VIX low",
    cprSignal:          isCE ? "Above CPR" : "Below CPR",
    futuresBasisSignal: isCE ? "Futures premium" : "Futures discount",
    orbSignal:          isCE ? "ORB breakout" : "ORB breakdown",
    vwapSignal:         isCE ? "VWAP hold" : "Below VWAP",
    volumeRvol:         "Volume surge",
    chochSignal:        isCE ? "CHOCH bullish" : "CHOCH bearish",
    oiChangeSignal:     isCE ? "OI buildup" : "Put OI surge",
    cvdSignal:          isCE ? "CVD buying" : "CVD selling",
  };
  const reasonLine = Object.entries(g?.breakdown || {})
    .filter(([,v]) => (v.earned||0) > 0)
    .sort((a,b) => (b[1].earned||0) - (a[1].earned||0))
    .slice(0,2)
    .map(([k]) => SIGNAL_LABELS[k] || k)
    .join(" + ");

  // IST time for alert header
  const istNow = new Date(new Date().toLocaleString("en-US",{timeZone:"Asia/Kolkata"}));
  const hh = String(istNow.getHours()).padStart(2,"0");
  const mm = String(istNow.getMinutes()).padStart(2,"0");
  const timeStr = `${hh}:${mm}`;

  // Size guide
  const sizeGuide = verdict==="STRONG" ? "Full size" : verdict==="MODERATE" ? "Half size" : "Small size / watch";

  let msg = `${icon} <b>${sym}</b> — 📌 Strike: <b>${atm}${type}</b>\n`;
  msg += `🕐 ${timeStr} IST  |  Score: ${score}/100 (${verdict})\n\n`;
  msg += `📊 Spot: ₹${spot?.toFixed ? spot.toFixed(1) : spot}\n`;
  if (optLtp) msg += `💵 Option price: <b>₹${optLtp}</b>${lot && capital ? ` × ${lot} = <b>${capital}</b>` : ""}\n`;
  if (tgt)  msg += `🎯 Target: ₹${tgt}\n`;
  if (stop) msg += `🛑 Stop loss: ₹${stop}\n`;
  if (reasonLine) msg += `📝 ${reasonLine}\n`;
  msg += `\n——————————————\n<b>DiLiP's Research Lab 🔬</b>`;
  sendTelegram(msg, { sym, type, verdict, score }).catch(() => {});
}
// ─────────────────────────────────────────────────────────────────────────────

app.get("/tg-log", (req, res) => {
  res.json({ enabled: TG_ENABLED, log: TG_LOG });
});

app.post("/set-min-confidence", (req, res) => {
  const v = parseInt(req.body?.value);
  if (!Number.isFinite(v) || v < 0 || v > 100) return res.status(400).json({status:false, message:"value must be 0-100"});
  MIN_CONFIDENCE = v;
  log(`Min confidence set to ${v}% (from app settings)`, "INFO");
  res.json({status:true, minConfidence: MIN_CONFIDENCE});
});
app.post("/set-tg-enabled", (req, res) => {
  const enabled = req.body?.enabled;
  TG_ENABLED = enabled !== false && enabled !== 0;
  log(`Telegram alerts ${TG_ENABLED ? "ENABLED" : "DISABLED"} (from app settings)`, "INFO");
  res.json({status:true, tgEnabled: TG_ENABLED});
});
app.get("/tg-status", (req, res) => {
  res.json({status:true, tgEnabled: TG_ENABLED});
});
app.get("/health",(e,t)=>{const a=Object.keys(BIAS_CACHE).length,s=Object.values(BIAS_CACHE).filter(e=>Date.now()-e.fetchTime<BIAS_TTL).length;const ms=marketStatus();t.json({status:"ok",authenticated:isAuthenticated(),client:SESSION.clientCode||null,tokenExpiry:SESSION.expiresAt?new Date(SESSION.expiresAt).toLocaleTimeString("en-IN"):null,market:ms,biasCache:{total:a,fresh:s},oiHistorySymbols:Object.keys(OI_HISTORY).length,signalLogCount:SIGNAL_LOG.length})})
app.post("/clear-cache",(e,t)=>{const a=Object.keys(BIAS_CACHE).length;Object.keys(BIAS_CACHE).forEach(e=>delete BIAS_CACHE[e]),log(`Bias cache cleared (${a} entries removed)`,"INFO"),t.json({status:!0,message:`Cleared ${a} cache entries`})})
app.post("/login",async(e,t)=>{try{const{clientCode:a,password:s,apiKey:n,totpSecret:o}=e.body;if(!a||!s||!n)return log("Login: Missing required fields","WARN"),t.status(400).json({status:!1,message:"clientCode, password, and apiKey are required"});SESSION.clientCode=a,SESSION.apiKey=n;let r="";o&&o.trim()&&(r=generateTOTP(o),r?log(`TOTP generated: ${r}`):log("TOTP secret invalid — proceeding without 2FA","WARN")),log(`Authenticating ${a}...`);const i=(await axios.post(`${ANGEL_API}/rest/auth/angelbroking/user/v1/loginByPassword`,{clientcode:a,password:s,totp:r},{headers:getHeaders(!1),timeout:25e3})).data;if(!0===i.status&&i.data)return SESSION.jwtToken=i.data.jwtToken,SESSION.refreshToken=i.data.refreshToken,SESSION.feedToken=i.data.feedToken,SESSION.expiresAt=Date.now()+288e5,log(`✅ Login successful — ${a}`,"OK"),t.json({status:!0,message:"Login successful",client:a,tokenExpiry:new Date(SESSION.expiresAt).toLocaleTimeString("en-IN")});const l=i.message||i.errorcode||"Unknown error";return log(`❌ Login failed: ${l}`,"ERR"),t.status(401).json({status:!1,message:l})}catch(e){const a=e.response?.data?.message||e.response?.data?.errorcode||e.message;log(`❌ Login error: ${a}`,"ERR"),t.status(500).json({status:!1,message:a||"Connection error — check if Angel One API is reachable"})}})
app.post("/quote",async(e,t)=>{if(!isAuthenticated())return t.status(401).json({status:!1,message:"Not authenticated — login first"});try{const a=await angelRequest("POST",`${ANGEL_API}/rest/secure/angelbroking/market/v1/quote/`,e.body);t.json(a.data)}catch(e){const a=e.response?.data?.message||e.message;log(`Quote error: ${a}`,"WARN"),t.status(e.response?.status||500).json({status:!1,message:a})}})
// Real feature (2026-08-27): Angel One's dedicated Option Greeks API -- returns delta,
// gamma, theta, vega, and impliedVolatility per strike for a given underlying+expiry.
// Added specifically to support the user's "fuel" concept -- an option that isn't moving
// aggressively even when the stock does is usually a low-IV problem, invisible from OI
// data alone. Body: {name: "TCS", expirydate: "25APR2024"} (Angel One's own field names).
// Known real limitation from Angel One's own SmartAPI forum: can return stale/incorrect
// data mixing weekly vs monthly expiries, or "No Data Available" for some symbols -- treat
// this as best-effort supplementary data, never a hard gate, until proven reliable.
app.post("/option-greeks",async(e,t)=>{if(!isAuthenticated())return t.status(401).json({status:!1,message:"Not authenticated — login first"});try{const a=await angelRequest("POST",`${ANGEL_API}/rest/secure/angelbroking/marketData/v1/optionGreek`,e.body);t.json(a.data)}catch(e){const a=e.response?.data?.message||e.message;log(`Option Greeks error: ${a}`,"WARN"),t.status(e.response?.status||500).json({status:!1,message:a})}})
app.post("/candles",async(e,t)=>{if(!isAuthenticated())return t.status(401).json({status:!1,message:"Not authenticated"});try{const a=await angelRequest("POST",`${ANGEL_API}/rest/secure/angelbroking/historical/v1/getCandleData`,e.body);t.json(a.data)}catch(e){const a=e.response?.data?.message||e.message;t.status(e.response?.status||500).json({status:!1,message:a})}})

// NanaLogic setup endpoint (2026-09-11): fetches ~200 days of daily candles (enough
// for 52 weekly bars after aggregation), runs the weekly S/R + daily trigger + OI-case
// setup detector. oiCase (1-8) must be passed in from the caller's own /oi-analysis
// call (callOiCase for CE checks, putOiCase for PE checks) -- this endpoint does not
// re-fetch OI itself to avoid a duplicate expensive call per scan cycle.
app.post("/nana-setup",async(req,res)=>{
  if(!isAuthenticated())return res.status(401).json({status:false,message:"Not authenticated"});
  const {symbolToken,exchange,spotPrice,oiCase,atr14}=req.body;
  if(!symbolToken||!spotPrice)return res.status(400).json({status:false,message:"symbolToken and spotPrice required"});
  try{
    const now=new Date(new Date().toLocaleString("en-US",{timeZone:"Asia/Kolkata"}));
    const todate=now.toISOString().slice(0,10)+" 15:30";
    const fromDt=new Date(now);
    fromDt.setDate(fromDt.getDate()-200);
    const fromdate=fromDt.toISOString().slice(0,10)+" 09:15";
    const candleResp=await throttledCandleRequest({exchange:exchange||"NSE",symboltoken:String(symbolToken),interval:"ONE_DAY",fromdate,todate},exchange||"NSE");
    const dailyRaw=candleResp.data?.data||[];
    if(dailyRaw.length<15){
      return res.json({status:true,valid:false,reason:`Not enough daily candles (${dailyRaw.length}) for setup check`});
    }
    const dailyCandles=nanaLogic.rawDailyToObjects(dailyRaw);
    const weeklyCandles=nanaLogic.dailyCandlesToWeekly(dailyRaw);
    const result=nanaLogic.nanaLogicSetup(weeklyCandles,dailyCandles,parseFloat(spotPrice),oiCase!=null?parseInt(oiCase):null,atr14?parseFloat(atr14):null);
    res.json({status:true,...result,candleCount:dailyRaw.length,weeklyBarCount:weeklyCandles.length});
  }catch(e){
    const msg=e.response?.data?.message||e.message;
    log(`NanaLogic setup error: ${msg}`,"WARN");
    res.status(e.response?.status||500).json({status:false,message:msg});
  }
});

const BIAS_CACHE={},BIAS_TTL=3e5;
let _lastAngelCall=0;
async function angelRateLimit(){const e=Date.now()-_lastAngelCall;e<300&&await new Promise(t=>setTimeout(t,300-e)),_lastAngelCall=Date.now()}
let _lastCandleCall=0;
async function throttledCandleRequest(e,t){const a=Date.now()-_lastCandleCall;return a<600&&await new Promise(e=>setTimeout(e,600-a)),_lastCandleCall=Date.now(),angelRequest("POST",`${ANGEL_API}/rest/secure/angelbroking/historical/v1/getCandleData`,e)}

function calcEMA(e,t){if(e.length<t)return null;const a=2/(t+1);let s=e.slice(0,t).reduce((e,t)=>e+t,0)/t;for(let n=t;n<e.length;n++)s=e[n]*a+s*(1-a);return parseFloat(s.toFixed(2))}
// Real feature (2026-09-05, #5): KAMA (Kaufman's Adaptive Moving Average), standard
// KAMA(10,2,30) settings per Kaufman's own recommendation. Adapts its own speed to
// market noise -- moves fast in trending conditions, slow/flat in choppy/sideways ones
// (complements the ADX regime detector from Stage 1, doesn't replace it). Uses closes
// array already computed for RSI/EMA -- zero new API calls.
// Real feature (2026-09-05, #7): price z-score vs its own rolling mean/std, replacing
// fixed Bollinger 2-sigma with a genuine statistical measure -- tells you how many
// standard deviations the CURRENT price is from its own recent normal range, same
// concept as rsiZScore but applied to raw price instead of RSI. Uses closes array
// already computed -- zero new API calls.
// Real feature (2026-09-05, #10): absorption detection -- a candle with unusually HIGH
// volume but unusually SMALL price range suggests large orders being absorbed without
// moving price (institutional activity), which per the framework "precedes a move once
// it completes". Compares the most recent candle's volume/range against the average of
// the prior N candles. Uses candle array already fetched -- zero new API calls.
function detectAbsorption(candles,lookback=10){
  if(!candles||candles.length<lookback+1)return{detected:false,volRatio:null,rangeRatio:null};
  const recent=candles[candles.length-1];
  const prior=candles.slice(-lookback-1,-1);
  const recentVol=parseFloat(recent[5])||0;
  const recentRange=Math.abs(parseFloat(recent[2])-parseFloat(recent[3]));
  const avgVol=prior.reduce((a,c)=>a+(parseFloat(c[5])||0),0)/prior.length;
  const avgRange=prior.reduce((a,c)=>a+Math.abs(parseFloat(c[2])-parseFloat(c[3])),0)/prior.length;
  if(avgVol===0||avgRange===0)return{detected:false,volRatio:null,rangeRatio:null};
  const volRatio=parseFloat((recentVol/avgVol).toFixed(2));
  const rangeRatio=parseFloat((recentRange/avgRange).toFixed(2));
  // High volume (>1.5x normal) but compressed range (<0.6x normal) = absorption signature
  const detected=volRatio>1.5&&rangeRatio<0.6;
  return{detected,volRatio,rangeRatio};
}
function priceZScore(closes,period=20){
  if(closes.length<period)return{zscore:0,mean:null,std:null};
  const recent=closes.slice(-period);
  const mean=recent.reduce((a,b)=>a+b,0)/recent.length;
  const variance=recent.reduce((a,b)=>a+(b-mean)*(b-mean),0)/recent.length;
  const std=Math.sqrt(variance);
  const current=closes[closes.length-1];
  const zscore=std>0?parseFloat(((current-mean)/std).toFixed(2)):0;
  return{zscore,mean:parseFloat(mean.toFixed(2)),std:parseFloat(std.toFixed(2))};
}
function calcKAMA(closes,erPeriod=10,fastPeriod=2,slowPeriod=30){
  if(closes.length<erPeriod+1)return null;
  const fastSC=2/(fastPeriod+1),slowSC=2/(slowPeriod+1);
  let kama=closes.slice(0,erPeriod).reduce((a,b)=>a+b,0)/erPeriod; // seed: simple mean of first window
  for(let i=erPeriod;i<closes.length;i++){
    const change=Math.abs(closes[i]-closes[i-erPeriod]);
    let volatility=0;
    for(let j=i-erPeriod+1;j<=i;j++)volatility+=Math.abs(closes[j]-closes[j-1]);
    const er=volatility>0?change/volatility:0;
    const sc=Math.pow(er*(fastSC-slowSC)+slowSC,2);
    kama=kama+sc*(closes[i]-kama);
  }
  return parseFloat(kama.toFixed(2));
}
function calcRSI14(e){if(e.length<15)return 50;let t=0,a=0;for(let s=1;s<=14;s++){const n=e[s]-e[s-1];n>0?t+=n:a-=n}let s=t/14,n=a/14;for(let t=15;t<e.length;t++){const a=e[t]-e[t-1];s=(13*s+Math.max(a,0))/14,n=(13*n+Math.max(-a,0))/14}return 0===n?100:parseFloat((100-100/(1+s/n)).toFixed(2))}
// Real feature (2026-09-05): Intraday Momentum Index (IMI) -- per user's own research this
// session, confirmed genuine and specifically recommended for intraday options trading
// (unlike RSI which compares close-to-prevclose across days, IMI compares close-to-OPEN
// within each candle, making it a sharper same-day momentum read). Formula (Chande):
// IMI = 100 * Gains / (Gains + Losses), where Gains/Losses come from close-vs-open per
// candle, not close-vs-prevclose. Uses the SAME candle array already fetched for RSI --
// zero new API calls. Takes the last n candles (default 14, matching RSI's own period).
function calcIMI(candles,n=14){
  if(!candles||candles.length<n)return 50;
  const recent=candles.slice(-n);
  let gains=0,losses=0;
  recent.forEach(c=>{
    const open=parseFloat(c[1]),close=parseFloat(c[4]);
    if(close>open)gains+=(close-open);
    else if(close<open)losses+=(open-close);
  });
  if(gains+losses===0)return 50;
  return parseFloat((100*gains/(gains+losses)).toFixed(2));
}
function calcMACD(e,t=12,a=26,s=9){if(e.length<a+s)return null;const n=[],o=[],r=2/(t+1),i=2/(a+1);let l=e.slice(0,t).reduce((e,t)=>e+t,0)/t;n.push(l);for(let a=t;a<e.length;a++)l=e[a]*r+l*(1-r),n.push(l);let c=e.slice(0,a).reduce((e,t)=>e+t,0)/a;o.push(c);for(let t=a;t<e.length;t++)c=e[t]*i+c*(1-i),o.push(c);const u=a-t,p=o.map((e,t)=>parseFloat((n[t+u]-e).toFixed(4)));if(p.length<s)return null;const d=2/(s+1);let g=p.slice(0,s).reduce((e,t)=>e+t,0)/s;const m=[g];for(let e=s;e<p.length;e++)g=p[e]*d+g*(1-d),m.push(g);const h=p[p.length-1],S=m[m.length-1],E=p[p.length-2],f=m[m.length-2],I=parseFloat((h-S).toFixed(4));let N="NONE";return void 0!==E&&void 0!==f&&(E<=f&&h>S?N="BULLISH":E>=f&&h<S&&(N="BEARISH")),{macdLine:parseFloat(h.toFixed(4)),signalLine:parseFloat(S.toFixed(4)),histogram:I,crossover:N,aboveSignal:h>S}}
function calcATR(e,t=14){if(e.length<t+1)return null;const a=[];for(let t=1;t<e.length;t++){const s=parseFloat(e[t][2]),n=parseFloat(e[t][3]),o=parseFloat(e[t-1][4]);a.push(Math.max(s-n,Math.abs(s-o),Math.abs(n-o)))}let s=a.slice(0,t).reduce((e,t)=>e+t,0)/t;for(let e=t;e<a.length;e++)s=(s*(t-1)+a[e])/t;return parseFloat(s.toFixed(2))}
// Real feature (2026-09-05, Stage 1): ADX(14) -- measures trend strength (not direction).
// Standard Wilder formula: +DM/-DM from consecutive highs/lows, smoothed, then DX=100*
// |+DI-DI-|/(+DI+DI-), ADX = smoothed average of DX. Zero new API calls -- same candle
// array already fetched for RSI/ATR/Supertrend.
function calcADX(e,t=14){
  if(e.length<t*2+1)return null;
  const high=e.map(c=>parseFloat(c[2])),low=e.map(c=>parseFloat(c[3])),close=e.map(c=>parseFloat(c[4]));
  const plusDM=[],minusDM=[],tr=[];
  for(let i=1;i<e.length;i++){
    const upMove=high[i]-high[i-1],downMove=low[i-1]-low[i];
    plusDM.push(upMove>downMove&&upMove>0?upMove:0);
    minusDM.push(downMove>upMove&&downMove>0?downMove:0);
    tr.push(Math.max(high[i]-low[i],Math.abs(high[i]-close[i-1]),Math.abs(low[i]-close[i-1])));
  }
  const smooth=(arr,period)=>{
    let s=arr.slice(0,period).reduce((a,b)=>a+b,0);
    const out=[s];
    for(let i=period;i<arr.length;i++){s=s-(s/period)+arr[i];out.push(s);}
    return out;
  };
  const smoothTR=smooth(tr,t),smoothPlusDM=smooth(plusDM,t),smoothMinusDM=smooth(minusDM,t);
  const dx=[];
  for(let i=0;i<smoothTR.length;i++){
    if(smoothTR[i]===0){dx.push(0);continue;}
    const plusDI=100*smoothPlusDM[i]/smoothTR[i],minusDI=100*smoothMinusDM[i]/smoothTR[i];
    const sum=plusDI+minusDI;
    dx.push(sum===0?0:100*Math.abs(plusDI-minusDI)/sum);
  }
  if(dx.length<t)return null;
  let adx=dx.slice(0,t).reduce((a,b)=>a+b,0)/t;
  for(let i=t;i<dx.length;i++)adx=(adx*(t-1)+dx[i])/t;
  return parseFloat(adx.toFixed(2));
}
// 2026-10-12: RSI divergence detector — compares last 2 price swing lows (for CE) or
// highs (for PE) vs RSI at those same points. Bullish divergence = price lower low but
// RSI higher low = hidden buying. Zero new API calls — uses same candles + closes arrays
// already computed above.
function calcRSIDivergence(candles, closes){
  try {
    if(!candles||candles.length<20||!closes||closes.length<20) return {bullish:false,bearish:false,note:"insufficient data"};
    // Find last 3 swing lows and highs using a 3-candle pivot (prev > curr < next)
    const lows=[], highs=[];
    for(let i=2;i<closes.length-2;i++){
      const c=closes[i],p=closes[i-1],n=closes[i+1],pp=closes[i-2],nn=closes[i+2];
      if(c<p&&c<n&&c<=pp&&c<=nn) lows.push({idx:i,price:c});
      if(c>p&&c>n&&c>=pp&&c>=nn) highs.push({idx:i,price:c});
    }
    if(lows.length<2&&highs.length<2) return {bullish:false,bearish:false,note:"not enough pivots"};
    // Compute RSI at each pivot using a 14-period window ending at that candle
    function rsiAt(idx){
      const slice=closes.slice(Math.max(0,idx-28),idx+1);
      return calcRSI14(slice);
    }
    let bullish=false, bearish=false, note="no divergence";
    // Bullish: last 2 price lows: lower low, but RSI: higher low
    if(lows.length>=2){
      const l1=lows[lows.length-2], l2=lows[lows.length-1];
      const rsi1=rsiAt(l1.idx), rsi2=rsiAt(l2.idx);
      if(l2.price < l1.price && rsi2 > rsi1+2){
        bullish=true;
        note=`Bullish divergence: price ${l1.price.toFixed(0)}→${l2.price.toFixed(0)} (lower low), RSI ${rsi1.toFixed(1)}→${rsi2.toFixed(1)} (higher low)`;
      }
    }
    // Bearish: last 2 price highs: higher high, but RSI: lower high
    if(highs.length>=2){
      const h1=highs[highs.length-2], h2=highs[highs.length-1];
      const rsi1=rsiAt(h1.idx), rsi2=rsiAt(h2.idx);
      if(h2.price > h1.price && rsi2 < rsi1-2){
        bearish=true;
        note=`Bearish divergence: price ${h1.price.toFixed(0)}→${h2.price.toFixed(0)} (higher high), RSI ${rsi1.toFixed(1)}→${rsi2.toFixed(1)} (lower high)`;
      }
    }
    return {bullish, bearish, note};
  } catch(e){ return {bullish:false,bearish:false,note:"error"}; }
}

// Real feature (2026-09-05, Stage 1): regime classification via ADX percentile against
// the stock's OWN recent ADX history (not a fixed cutoff like "ADX>25=trending", which
// is a generic rule that doesn't adapt per stock). Top 30% of recent ADX readings =
// TREND, bottom 30% = RANGE, middle 40% = TRANSITION. Requires storing a short rolling
// ADX history per symbol -- in-memory only, resets on server restart (matches how
// STRIKE_HISTORY/BIAS_CACHE already work, no new persistence layer needed).
const ADX_HISTORY={};
function classifyRegime(sym,currentADX){
  if(currentADX==null)return{regime:"UNKNOWN",percentile:null};
  if(!ADX_HISTORY[sym])ADX_HISTORY[sym]=[];
  ADX_HISTORY[sym].push(currentADX);
  if(ADX_HISTORY[sym].length>100)ADX_HISTORY[sym].shift(); // cap at 100 readings, matches "last 60-100 sessions" spec
  const hist=ADX_HISTORY[sym];
  if(hist.length<10)return{regime:"TRANSITION",percentile:null}; // not enough history yet -- stay cautious, don't guess
  const sorted=[...hist].sort((a,b)=>a-b);
  const rank=sorted.filter(v=>v<=currentADX).length;
  const percentile=parseFloat((100*rank/sorted.length).toFixed(1));
  let regime;
  if(percentile>=70)regime="TREND";
  else if(percentile<=30)regime="RANGE";
  else regime="TRANSITION";
  return{regime,percentile};
}
// Real feature (2026-09-05, Stage 2): adaptive RSI via z-score against the stock's OWN
// recent RSI distribution, replacing fixed 70/30 cutoffs. A z-score of +1.5 means "this
// RSI reading is 1.5 standard deviations above this stock's own recent normal range" --
// meaningfully different from a blanket "RSI>70" that treats a naturally volatile stock
// the same as a naturally calm one. Same in-memory rolling-history pattern as ADX_HISTORY.
const RSI_HISTORY={};
function rsiZScore(sym,currentRSI){
  if(currentRSI==null)return{zscore:0,mean:null,std:null};
  if(!RSI_HISTORY[sym])RSI_HISTORY[sym]=[];
  RSI_HISTORY[sym].push(currentRSI);
  if(RSI_HISTORY[sym].length>100)RSI_HISTORY[sym].shift();
  const hist=RSI_HISTORY[sym];
  if(hist.length<10)return{zscore:0,mean:currentRSI,std:null}; // not enough history -- neutral, don't guess
  const mean=hist.reduce((a,b)=>a+b,0)/hist.length;
  const variance=hist.reduce((a,b)=>a+(b-mean)*(b-mean),0)/hist.length;
  const std=Math.sqrt(variance);
  const zscore=std>0?parseFloat(((currentRSI-mean)/std).toFixed(2)):0;
  return{zscore,mean:parseFloat(mean.toFixed(1)),std:parseFloat(std.toFixed(2))};
}
function calcSupertrend(e,t=10,a=3){if(e.length<t+2)return null;const s=e.map(e=>parseFloat(e[2])),n=e.map(e=>parseFloat(e[3])),o=e.map(e=>parseFloat(e[4])),r=[0];for(let t=1;t<e.length;t++)r.push(Math.max(s[t]-n[t],Math.abs(s[t]-o[t-1]),Math.abs(n[t]-o[t-1])));let i=r.slice(1,t+1).reduce((e,t)=>e+t,0)/t;const l=new Array(t+1).fill(0);l.push(i);for(let a=t+1;a<e.length;a++)i=(i*(t-1)+r[a])/t,l.push(i);const c=[],u=[];for(let t=0;t<e.length;t++){const e=(s[t]+n[t])/2;c.push(e+a*(l[t]||0)),u.push(e-a*(l[t]||0))}const p=[...c],d=[...u],g=new Array(e.length).fill(0),m=new Array(e.length).fill(1);for(let a=t+1;a<e.length;a++)p[a]=c[a]<p[a-1]||o[a-1]>p[a-1]?c[a]:p[a-1],d[a]=u[a]>d[a-1]||o[a-1]<d[a-1]?u[a]:d[a-1],g[a-1]===p[a-1]?g[a]=o[a]>p[a]?d[a]:p[a]:g[a]=o[a]<d[a]?p[a]:d[a],m[a]=o[a]>g[a]?1:-1;const h=e.length-1,S=m[h-1],E=m[h];let f="HOLD";return-1===S&&1===E&&(f="BUY"),1===S&&-1===E&&(f="SELL"),{supertrend:parseFloat(g[h].toFixed(2)),trend:1===E?"UP":"DOWN",signal:f}}
// CHOCH: Change of Character — detects structure flip on 15m candles
// Returns {detected:bool, direction:"BULLISH"|"BEARISH"|null, breakLevel:num, note:str}
function calcCHOCH(candles){
  if(!candles||candles.length<4)return{detected:false,direction:null,breakLevel:null,note:"Insufficient candles"};
  const highs=candles.map(c=>parseFloat(c[2]));
  const lows=candles.map(c=>parseFloat(c[3]));
  const closes=candles.map(c=>parseFloat(c[4]));
  const n=candles.length;
  // Find last swing high: a candle whose high > both neighbours
  let lastSwingHigh=null,lastSwingHighIdx=-1;
  for(let i=n-2;i>=1;i--){if(highs[i]>highs[i-1]&&highs[i]>highs[i+1]){lastSwingHigh=highs[i];lastSwingHighIdx=i;break;}}
  // Find last swing low: a candle whose low < both neighbours
  let lastSwingLow=null,lastSwingLowIdx=-1;
  for(let i=n-2;i>=1;i--){if(lows[i]<lows[i-1]&&lows[i]<lows[i+1]){lastSwingLow=lows[i];lastSwingLowIdx=i;break;}}
  const lastClose=closes[n-1];
  // Bullish CHOCH: close breaks ABOVE last swing high (structure flips bullish)
  if(lastSwingHigh&&lastClose>lastSwingHigh&&lastSwingHighIdx<n-1){
    return{detected:true,direction:"BULLISH",breakLevel:lastSwingHigh,note:`Close ${lastClose} broke swing high ${lastSwingHigh}`};
  }
  // Bearish CHOCH: close breaks BELOW last swing low (structure flips bearish)
  if(lastSwingLow&&lastClose<lastSwingLow&&lastSwingLowIdx<n-1){
    return{detected:true,direction:"BEARISH",breakLevel:lastSwingLow,note:`Close ${lastClose} broke swing low ${lastSwingLow}`};
  }
  return{detected:false,direction:null,breakLevel:null,note:"No structure break"};
}
function calcMaxPain(e){if(!e||0===e.length)return null;const t=e.map(e=>e.strike);let a=1/0,s=null;for(const n of t){let t=0;for(const a of e){t+=(a.CE_oi?Math.max(0,n-a.strike)*(a.CE_oi||0):0)+(a.PE_oi?Math.max(0,a.strike-n)*(a.PE_oi||0):0)}t<a&&(a=t,s=n)}return s}

app.post("/market-bias",async(e,t)=>{
  if(!isAuthenticated())return t.status(401).json({status:!1,message:"Not authenticated"});
  // MARKET HOURS GATE for bias
  const ms=marketStatus();
  if(!ms.open&&ms.code!=="PRE"){
    const cached=BIAS_CACHE[e.body?.symbolToken];
    if(cached)return t.json({...cached.data,fromCache:true,marketClosed:true,marketStatus:ms.label});
  }
  const{symbolToken:a,exchange:s="NSE",sym:symName}=e.body;
  if(!a)return t.status(400).json({status:!1,message:"symbolToken required"});
  const n=BIAS_CACHE[a];
  if(n&&Date.now()-n.fetchTime<BIAS_TTL)return t.json(n.data);
  try{const e=new Date,n=new Date(e.toLocaleString("en-US",{timeZone:"Asia/Kolkata"})),o=n.toISOString().slice(0,10),r=new Date(n);let i=1;1===r.getDay()?i=3:0===r.getDay()&&(i=2),r.setDate(r.getDate()-i);const l=r.toISOString().slice(0,10),c=new Date(n);c.setDate(c.getDate()-10);const u=c.toISOString().slice(0,10)+" 09:15",p=o+" 15:30";let d;try{d=await throttledCandleRequest({exchange:s,symboltoken:a,interval:"FIFTEEN_MINUTE",fromdate:u,todate:p},s)}catch(e){const t=e.response?.status;if(403!==t&&429!==t)throw e;log(`Candle 403/429 for ${a} — waiting 2s then retrying`,"WARN"),await new Promise(e=>setTimeout(e,2e3)),_lastCandleCall=Date.now(),d=await angelRequest("POST",`${ANGEL_API}/rest/secure/angelbroking/historical/v1/getCandleData`,{exchange:s,symboltoken:a,interval:"FIFTEEN_MINUTE",fromdate:u,todate:p})}const g=d.data?.data||[];if(g.length<10){const e={status:!0,bias:"NEUTRAL",ltp:null,ema20:null,ema50:null,rsi:50,imi:50,vwap:null,aboveVwap:null,pdh:null,pdl:null,orb_high:null,orb_low:null,cpr:null,futuresBasis:null,choch:null,pseudoCvd:null,volRatio:1,macd:null,atr:null,supertrend:null,isExpiryDay:!1,atrStopLong:null,atrStopShort:null,candleCount:g.length,candleConfluence:{score:null,earned:0,max:64,breakdown:{},gate:"INSUFFICIENT_DATA"},candleProjection:{projected:null,bias:"NEUTRAL",confidence:0,gate:"INSUFFICIENT_DATA"},fromCache:!1};return BIAS_CACHE[a]={data:e,fetchTime:Date.now()},t.json(e)}const m=g.map(e=>parseFloat(e[4]));(g.map(e=>parseFloat(e[5])));const h=calcEMA(m,20),S=calcEMA(m,50),E=m[m.length-1];let f="NEUTRAL";h&&S?E>h&&h>S?f="BULLISH":E<h&&h<S&&(f="BEARISH"):h&&(f=E>h?"BULLISH":"BEARISH");const I=g.filter(e=>e[0].slice(0,10)===l),N=I.length?Math.max(...I.map(e=>parseFloat(e[2]))):null,A=I.length?Math.min(...I.map(e=>parseFloat(e[3]))):null,k=g.filter(e=>e[0].slice(0,10)===o),C=k.slice(0,2),O=C.length?Math.max(...C.map(e=>parseFloat(e[2]))):null,T=C.length?Math.min(...C.map(e=>parseFloat(e[3]))):null,y=k.reduce((e,t)=>e+parseFloat(t[5]),0),w=g.filter(e=>e[0].slice(0,10)!==o),b={};w.forEach(e=>{const t=e[0].slice(0,10);b[t]=(b[t]||0)+parseFloat(e[5])});const _=Object.values(b),F=_.length?_.reduce((e,t)=>e+t,0)/_.length:0,R=26,x=Math.min(k.length/R,1),P=F*Math.max(x,.15),L=P>0?parseFloat((y/P).toFixed(2)):1,D=calcRSI14(m),IMI_val=calcIMI(g),$=calcMACD(m),M=calcATR(g),U=calcSupertrend(g),ADX_val=calcADX(g),REGIME=classifyRegime(a,ADX_val),RSI_Z=rsiZScore(a,D),RSI_DIV=calcRSIDivergence(g,m);
  const PRICE_Z=priceZScore(m);
  const ABSORPTION=detectAbsorption(g);
  const KAMA_now=calcKAMA(m),KAMA_prev=m.length>1?calcKAMA(m.slice(0,-1)):null;
  const KAMA_slope=(KAMA_now!=null&&KAMA_prev!=null)?(KAMA_now>KAMA_prev?"UP":KAMA_now<KAMA_prev?"DOWN":"FLAT"):"UNKNOWN";
  const expiryInfo=getExpiryWeekInfo("");
  let B=0,j=0;k.forEach(e=>{const t=(parseFloat(e[2])+parseFloat(e[3])+parseFloat(e[4]))/3,a=parseFloat(e[5]);B+=t*a,j+=a});const H=j>0?parseFloat((B/j).toFixed(2)):null;
  // Candle-structure confluence (2026-09-27): 16-parameter blind-projection-validated
  // reliability score, computed on TODAY's candles only (k), same raw-array shape as
  // /market-bias already uses elsewhere. Reuses H (vwap) and $ (macd) already computed
  // above -- zero new API calls, zero recomputation. Used as a cap/gate downstream in
  // /signal-analysis, same pattern as the existing TRANSITION regime cap -- never blended
  // into SIGNAL_WEIGHTS since it measures structural reliability, not direction.
  const CANDLE_CONFLUENCE=computeCandleConfluence(k,{vwap:H,macdHist:$?.histogram??$?.hist??null});
  // Next-candle projection (2026-09-28, user request): a "70% confluence" score only
  // describes candles that already closed -- it can't claim to "know" the next move.
  // This instead projects the next 15m candle's OHLC from the SAME already-computed
  // inputs (ATR=M, EMA20=h, EMA50=S, VWAP=H, volRatio=L) -- zero new API calls -- and
  // derives BULLISH/BEARISH/NEUTRAL from where that projection lands. Replaces the
  // confluence score as the Candle Confluence tab's basis; old function/field kept
  // for backward compat but no longer drives the badge.
  const CANDLE_PROJECTION=projectNextCandle(k,{vwap:H,ema20:h,ema50:S,atr:M,volRatio:L});
// Volume+Price direction match
const recentCandles=k.slice(-3);const volUp=recentCandles.reduce((s,c)=>s+parseFloat(c[5]),0)/Math.max(recentCandles.length,1);const priceUp=recentCandles.length>=2&&parseFloat(recentCandles[recentCandles.length-1][4])>parseFloat(recentCandles[0][4]);const priceDown=recentCandles.length>=2&&parseFloat(recentCandles[recentCandles.length-1][4])<parseFloat(recentCandles[0][4]);const volMatch=L>=1.2&&((f==="BULLISH"&&priceUp)||(f==="BEARISH"&&priceDown));const volFake=L>=1.2&&((f==="BULLISH"&&priceDown)||(f==="BEARISH"&&priceUp));
// Volume dry up: last 3 candles all below 0.5x avg
const last3Vols=k.slice(-3).map(c=>parseFloat(c[5]));const avgVolPerCandle=P>0?P/Math.max(R,1):1;const volDryUp=last3Vols.length===3&&last3Vols.every(v=>v<0.5*avgVolPerCandle);
const CHOCH=calcCHOCH(k);
// CPR (Central Pivot Range) — uses prev day OHLC already computed (N=PDH, A=PDL, I=prev day candles)
const PDC=I.length?parseFloat(I[I.length-1][4]):null;
const CPR_PIVOT=N&&A&&PDC?parseFloat(((N+A+PDC)/3).toFixed(2)):null;
const CPR_TOP=N&&A?parseFloat(((N+A)/2).toFixed(2)):null;
const CPR_BOT=CPR_PIVOT&&CPR_TOP?parseFloat((2*CPR_PIVOT-CPR_TOP).toFixed(2)):null;
const CPR_WIDTH=CPR_TOP&&CPR_BOT?parseFloat((CPR_TOP-CPR_BOT).toFixed(2)):null;
const CPR_NARROW=CPR_WIDTH&&N&&A?(CPR_WIDTH/(N-A))<0.15:null; // narrow CPR = trending day likely
let CPR_POS="UNKNOWN";
if(CPR_TOP&&CPR_BOT&&E){if(E>CPR_TOP)CPR_POS="ABOVE";else if(E<CPR_BOT)CPR_POS="BELOW";else CPR_POS="INSIDE";}
const cpr={pivot:CPR_PIVOT,top:CPR_TOP,bot:CPR_BOT,width:CPR_WIDTH,narrow:CPR_NARROW,position:CPR_POS};
// Futures Basis — fetch near-month futures LTP, compute basis vs spot
let futuresBasis=null;
try{
  const futToken=symName?await getNSEFuturesToken(symName):null;
  if(futToken){
    await angelRateLimit();
    const fq=await axios.post(`${ANGEL_API}/rest/secure/angelbroking/market/v1/quote/`,{mode:"LTP",exchangeTokens:{NFO:[futToken]}},{headers:getHeaders(true),timeout:8000});
    const fData=fq.data?.data?.fetched?.[0];
    if(fData){
      const futLTP=parseFloat(fData.ltp||0);
      if(futLTP>0&&E>0){
        const basis=parseFloat((futLTP-E).toFixed(2));
        const basisPct=parseFloat((basis/E*100).toFixed(2));
        const biasSide=basis>0?"PREMIUM":basis<0?"DISCOUNT":"FLAT";
        futuresBasis={futLTP,basis,basisPct,bias:biasSide};
      }
    }
  }
}catch(fe){log(`Futures basis fetch ${n}: ${fe.message}`,"WARN");}
// Pseudo-CVD: read accumulated depth delta for this token from CVD_CACHE
let pseudoCvd=null;
{const cvdEntry=CVD_CACHE[a];if(cvdEntry&&cvdEntry.cycleCount>0){const cvdBias=cvdEntry.cumulative>0?"BUYING":cvdEntry.cumulative<0?"SELLING":"NEUTRAL";pseudoCvd={cumulative:cvdEntry.cumulative,cycleCount:cvdEntry.cycleCount,bias:cvdBias,lastTs:cvdEntry.lastTs};}}
const V={status:!0,bias:f,ltp:E,ema20:h,ema50:S,rsi:D,rsiZ:RSI_Z.zscore,imi:IMI_val,kama:KAMA_now,kamaSlope:KAMA_slope,priceZ:PRICE_Z.zscore,absorptionDetected:ABSORPTION.detected,absorptionVolRatio:ABSORPTION.volRatio,adx:ADX_val,regime:REGIME.regime,regimePercentile:REGIME.percentile,rsiDivergence:RSI_DIV,vwap:H,aboveVwap:H?E>H:null,pdh:N,pdl:A,orb_high:O,orb_low:T,cpr,futuresBasis,choch:CHOCH,pseudoCvd,volRatio:L,volPriceDir:volMatch?"MATCH":volFake?"FAKE":"NEUTRAL",volDryUp,macd:$||null,atr:M||null,supertrend:U||null,isExpiryDay:expiryInfo.isNSEExpiryDay,isExpiryWeek:expiryInfo.isNSEExpiryWeek,gammaWarning:expiryInfo.gammaWarning,daysToExpiry:expiryInfo.daysToNSEExpiry,atrStopLong:M&&E?parseFloat((E-1.5*M).toFixed(2)):null,atrStopShort:M&&E?parseFloat((E+1.5*M).toFixed(2)):null,candleCount:g.length,candleConfluence:CANDLE_CONFLUENCE,candleProjection:CANDLE_PROJECTION,fromCache:!1};BIAS_CACHE[a]={data:{...V,fromCache:!0},fetchTime:Date.now(),todayCandles:k,ema20:h,ema50:S,vwap:H,atr:M,volRatio:L,macdHist:$?.histogram??$?.hist??null},log(`Bias ${a}: ${f} RSI=${D} IMI=${IMI_val} EMA20=${h} bars=${g.length} expWk=${expiryInfo.isNSEExpiryWeek}`,"INFO"),t.json(V)}catch(e){const s=e.response?.status,o=e.response?.data?.message||e.message;if(log(`market-bias error [${s||"?"}] token=${a}: ${o}`,"WARN"),n)return log(`Serving stale bias cache for ${a}`,"INFO"),t.json({...n.data,fromCache:!0,stale:!0});t.json({status:!0,bias:"NEUTRAL",ltp:null,ema20:null,ema50:null,rsi:50,imi:50,vwap:null,aboveVwap:null,pdh:null,pdl:null,orb_high:null,orb_low:null,cpr:null,futuresBasis:null,choch:null,pseudoCvd:null,volRatio:1,candleCount:0,candleConfluence:{score:null,earned:0,max:64,breakdown:{},gate:"INSUFFICIENT_DATA"},candleProjection:{projected:null,bias:"NEUTRAL",confidence:0,gate:"INSUFFICIENT_DATA"},fromCache:!1,error:o})}})

const FII_DII_CACHE={data:null,fetchTime:0};
let NSE_COOKIE="";
async function getNSECookie(){if(NSE_COOKIE)return NSE_COOKIE;try{const e=(await axios.get("https://www.nseindia.com/",{headers:{"User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",Accept:"text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8","Accept-Language":"en-US,en;q=0.9","Accept-Encoding":"gzip, deflate, br",Connection:"keep-alive"},timeout:12e3})).headers["set-cookie"];return e&&(NSE_COOKIE=e.map(e=>e.split(";")[0]).join("; "),log("NSE session established","INFO")),NSE_COOKIE}catch(e){return log(`NSE session failed: ${e.message}`,"WARN"),""}}
async function fetchNSEFiiDii(){const e=await getNSECookie(),t={"User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",Accept:"application/json, text/plain, */*","Accept-Language":"en-US,en;q=0.9","Accept-Encoding":"gzip, deflate, br",Referer:"https://www.nseindia.com/",Origin:"https://www.nseindia.com",Connection:"keep-alive","sec-ch-ua":'"Not_A Brand";v="8", "Chromium";v="120"',"sec-ch-ua-mobile":"?0","sec-ch-ua-platform":'"Windows"',"Sec-Fetch-Dest":"empty","Sec-Fetch-Mode":"cors","Sec-Fetch-Site":"same-origin"};e&&(t.Cookie=e);return(await axios.get("https://www.nseindia.com/api/fiidiiTradeReact",{headers:t,timeout:12e3})).data||[]}

app.get("/fii-dii",async(e,t)=>{if(!isAuthenticated())return t.status(401).json({status:!1,message:"Not authenticated"});if(FII_DII_CACHE.data&&Date.now()-FII_DII_CACHE.fetchTime<18e5)return t.json(FII_DII_CACHE.data);try{let e;try{e=await fetchNSEFiiDii()}catch(t){log(`FII/DII first attempt failed (${t.response?.status||t.message}), resetting cookie and retrying...`,"WARN"),NSE_COOKIE="",e=await fetchNSEFiiDii()}const a=e.find(e=>"FII/FPI *"===e.category)||e[0],s=e.find(e=>"DII"===e.category)||e[1],n={status:!0,date:a?.date||(new Date).toLocaleDateString("en-IN"),fiiBuy:parseFloat(a?.buyValue||0),fiiSell:parseFloat(a?.sellValue||0),fiiNet:parseFloat(a?.netValue||0),diiBuy:parseFloat(s?.buyValue||0),diiSell:parseFloat(s?.sellValue||0),diiNet:parseFloat(s?.netValue||0)};n.instBias=n.fiiNet>500?"BULLISH":n.fiiNet<-500?"BEARISH":n.diiNet>500?"BULLISH":n.diiNet<-500?"BEARISH":"NEUTRAL",FII_DII_CACHE.data=n,FII_DII_CACHE.fetchTime=Date.now(),log(`FII: ₹${n.fiiNet}Cr · DII: ₹${n.diiNet}Cr · ${n.instBias}`,"INFO"),t.json(n)}catch(e){const a=e.response?.status;if(log(`FII/DII fetch failed: ${a||e.message}`,"WARN"),FII_DII_CACHE.data)return log("Serving stale FII/DII cache","INFO"),t.json({...FII_DII_CACHE.data,stale:!0});t.json({status:!0,fiiNet:0,diiNet:0,fiiBuy:0,fiiSell:0,diiBuy:0,diiSell:0,instBias:"NEUTRAL",message:"FII/DII unavailable"})}})

const VIX_CACHE={data:null,fetchTime:0};
function buildVixResult(e,t,a,s){let n="NORMAL";null!==e&&(n=e<12?"VERY_LOW":e<16?"LOW":e<20?"NORMAL":e<25?"ELEVATED":e<30?"HIGH":"EXTREME");return{status:!0,vix:e,regime:n,premiumBuyable:null===e||e<20,change:null!==t?parseFloat((t||0).toFixed(2)):null,changePct:null!==a?parseFloat((a||0).toFixed(2)):null,prevClose:s||null,guidance:"VERY_LOW"===n?"Low IV — good time to buy options":"LOW"===n?"Normal conditions — options fairly priced":"NORMAL"===n?"Watch carefully — IV rising":"ELEVATED"===n?"Options expensive — prefer selling or spreads":"HIGH"===n?"High volatility — avoid naked option buying":"EXTREME"===n?"Extreme fear — directional trades risky":"VIX data unavailable"}}

function getExpiryType(e){
  const t=(e||"").toUpperCase();
  // ALL instruments expire on LAST TUESDAY of month (NSE standard)
  const now=new Date(new Date().toLocaleString("en-US",{timeZone:"Asia/Kolkata"}));
  const todayJS=now.getDay(); // 0=Sun,1=Mon,2=Tue,3=Wed,4=Thu,5=Fri,6=Sat

  // Helper: last Tuesday of a given month
  function lastTueOf(yr,mn){
    const last=new Date(yr,mn,0); // last day of month
    const diff=(last.getDay()>=2?last.getDay()-2:last.getDay()+5);
    last.setDate(last.getDate()-diff);
    last.setHours(0,0,0,0);
    return last;
  }

  const todayMid=new Date(now.getFullYear(),now.getMonth(),now.getDate());
  const curLastTue=lastTueOf(now.getFullYear(),now.getMonth()+1);
  const dteMs=curLastTue-todayMid;
  const dte=Math.round(dteMs/86400000); // days to last Tuesday this month

  // NIFTY — weekly expiry every Tuesday
  // On expiry Tuesday: scan NEXT Tuesday's contract (not next month)
  // Only jump to next month if we're past monthly expiry
  if(t==="NIFTY"){
    if(todayJS===2){
      // Today is Tuesday — use NEXT weekly (7 days ahead)
      log(`NIFTY: today is Tuesday (weekly expiry) — scanning next week contract`,"INFO");
      return"NIFTY_NEXT_WEEKLY";
    }
    if(dte<=0){
      // Past monthly expiry
      log(`NIFTY: monthly expiry passed — scanning next month`,"INFO");
      return"NEXT_MONTH";
    }
    return"NIFTY_WEEKLY"; // current week's contract
  }

  // BANKNIFTY, FINNIFTY, MIDCPNIFTY — indices: always current month (next month only after expiry passed)
  const INDICES=["BANKNIFTY","FINNIFTY","MIDCPNIFTY"];
  if(INDICES.includes(t)){
    if(dte<0){
      log(`${t}: expiry passed — scanning next month`,"INFO");
      return"NEXT_MONTH";
    }
    return"MONTHLY";
  }
  // STOCKS only — switch to next month 5 days before expiry
  if(dte<=5){
    log(`${t}: ${dte}d to expiry — stock switching to next month`,"INFO");
    return"NEXT_MONTH";
  }
  return"MONTHLY";
}

app.get("/india-vix",async(e,t)=>{if(VIX_CACHE.data&&Date.now()-VIX_CACHE.fetchTime<3e5)return t.json(VIX_CACHE.data);try{const e=await getNSECookie(),a={"User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",Accept:"application/json, text/plain, */*",Referer:"https://www.nseindia.com/",Origin:"https://www.nseindia.com","sec-ch-ua-platform":'"Windows"',"Sec-Fetch-Dest":"empty","Sec-Fetch-Mode":"cors","Sec-Fetch-Site":"same-origin"};e&&(a.Cookie=e);const s=await axios.get("https://www.nseindia.com/api/allIndices",{headers:a,timeout:12e3}),n=(s.data?.data||[]).find(e=>"INDIA VIX"===e.index);if(!n){const e=await axios.get("https://www.nseindia.com/api/quote-derivative?symbol=INDIAVIX",{headers:a,timeout:12e3}),s=e.data?.underlyingValue||null;if(s){const e=buildVixResult(parseFloat(s),null,null,null);return VIX_CACHE.data=e,VIX_CACHE.fetchTime=Date.now(),t.json(e)}return t.json({status:!1,message:"India VIX not found in NSE indices"})}const o=buildVixResult(parseFloat(n.last||0),parseFloat(n.change||0),parseFloat(n.percentChange||0),parseFloat(n.previousClose||0));VIX_CACHE.data=o,VIX_CACHE.fetchTime=Date.now(),log(`India VIX: ${o.vix} (${o.regime}) chg=${o.changePct}%`,"INFO"),t.json(o)}catch(e){if(log(`India VIX fetch failed: ${e.message}`,"WARN"),VIX_CACHE.data)return t.json({...VIX_CACHE.data,stale:!0});t.json({status:!0,vix:null,regime:"UNKNOWN",premiumBuyable:!0,message:"VIX unavailable"})}})

app.post("/oi-analysis",async(e,t)=>{
  if(!isAuthenticated())return t.status(401).json({status:!1,message:"Not authenticated"});
  // MARKET HOURS GATE for OI
  const ms=marketStatus();
  if(!ms.open){
    log(`OI analysis blocked — market ${ms.code}`,"WARN");
    return t.status(400).json({status:!1,message:`Market is ${ms.label} — OI data will be stale. Scan only between 9:15 AM and 3:30 PM IST.`,marketStatus:ms});
  }
  const{symbol:a,spotPrice:s,expiry:n}=e.body;
  if(!a||!s)return t.status(400).json({status:!1,message:"symbol and spotPrice required"});
  const o=n||getExpiryType(a);
  try{await ensureInstruments("OI analysis");const i=a.toUpperCase(),l=parseFloat(s),c=new Date,u={JAN:0,FEB:1,MAR:2,APR:3,MAY:4,JUN:5,JUL:6,AUG:7,SEP:8,OCT:9,NOV:10,DEC:11};function r(e){if(!e)return null;const t=String(e).trim().toUpperCase(),a=t.match(/^(\d{1,2})([A-Z]{3})(\d{4})$/);if(a){const e=u[a[2]];if(void 0!==e)return new Date(+a[3],e,+a[1])}const s=t.match(/^(\d{4})(\d{2})(\d{2})$/);if(s)return new Date(+s[1],+s[2]-1,+s[3]);const n=t.match(/^(\d{4})-(\d{2})-(\d{2})$/);if(n)return new Date(+n[1],+n[2]-1,+n[3]);const o=new Date(e);return isNaN(o)?null:o}// Use 3:30 PM IST as expiry cutoff (not midnight) so today's contracts included until close
const _expiryEnd=new Date(c);_expiryEnd.setHours(15,30,0,0);
const p=SESSION._instruments.filter(e=>{if("NFO"!==e.exch_seg)return!1;if(!e.instrumenttype||!e.instrumenttype.includes("OPT"))return!1;const t=r(e.expiry);if(!t)return!1;const _tEnd=new Date(t);_tEnd.setHours(15,30,0,0);if(_tEnd<c)return!1;if(e.name&&e.name.toUpperCase()===i)return!0;if(e.symbol){const t=e.symbol.toUpperCase();if(t.startsWith(i)&&t.length>i.length&&/\d/.test(t[i.length]))return!0}return!1});if(!p.length)return t.json({status:!1,message:`No NFO options for ${i}`});const d=[...new Set(p.map(e=>e.expiry))].map(e=>({raw:e,date:r(e)})).filter(e=>e.date&&e.date>=c).sort((e,t)=>e.date-t.date);let g;if("MONTHLY"===o){
  const ge=c.getMonth(),me=c.getFullYear(),he=d.filter(e=>e.date.getMonth()===ge&&e.date.getFullYear()===me);
  g=(he[he.length-1]||d[0])?.raw;
}else if("NEXT_MONTH"===o){
  const Se=(c.getMonth()+1)%12,Ee=11===c.getMonth()?c.getFullYear()+1:c.getFullYear(),fe=d.filter(e=>e.date.getMonth()===Se&&e.date.getFullYear()===Ee);
  g=(fe[fe.length-1]||d[1]||d[0])?.raw;
  log(`NEXT_MONTH expiry selected: ${g}`,"INFO");
}else if("NIFTY_NEXT_WEEKLY"===o){
  // Next Tuesday's contract — skip today's expiry, take next available Tuesday
  const nowDay=c.getDay(); // 2=Tuesday
  const daysToNext=nowDay===2?7:(2-nowDay+7)%7||7;
  const nextTue=new Date(c);nextTue.setDate(c.getDate()+daysToNext);nextTue.setHours(0,0,0,0);
  const nextTuePlusTol=new Date(nextTue);nextTuePlusTol.setDate(nextTue.getDate()+1);
  // Find contract with expiry closest to next Tuesday
  const weeklyMatch=d.filter(e=>e.date>=nextTue&&e.date<nextTuePlusTol);
  g=(weeklyMatch[0]||d.find(e=>e.date>c)||d[0])?.raw;
  log(`NIFTY_NEXT_WEEKLY expiry selected: ${g}`,"INFO");
}else if("NIFTY_WEEKLY"===o){
  // Current week's NIFTY contract
  g=d[0]?.raw;
  log(`NIFTY_WEEKLY expiry selected: ${g}`,"INFO");
}else{
  g="NEXT"===o?(d[1]||d[0])?.raw:d[0]?.raw;
}if(!g)return t.json({status:!1,message:"No valid expiry"});const m=p.filter(e=>e.expiry===g),h=[...new Set(m.map(e=>parseFloat((parseFloat(e.strike)/100).toFixed(2))))].filter(e=>e>0).sort((e,t)=>e-t),S=h.reduce((e,t)=>Math.abs(t-l)<Math.abs(e-l)?t:e,h[0]),E=h.indexOf(S),f=10,I=h.slice(Math.max(0,E-f),E+f+1),N=[],A={};for(const Ie of I){const Ne=Math.round(100*Ie),Ae=m.filter(e=>Math.round(parseFloat(e.strike))===Ne&&e.symbol?.toUpperCase().endsWith("CE")),ke=m.filter(e=>Math.round(parseFloat(e.strike))===Ne&&e.symbol?.toUpperCase().endsWith("PE"));Ae[0]?.token&&(N.push(String(Ae[0].token)),A[String(Ae[0].token)]={strike:Ie,type:"CE"}),ke[0]?.token&&(N.push(String(ke[0].token)),A[String(ke[0].token)]={strike:Ie,type:"PE"})}const k={},C=50;for(let Ce=0;Ce<N.length;Ce+=C){const Oe=N.slice(Ce,Ce+C);try{await angelRateLimit();const Te=await axios.post(`${ANGEL_API}/rest/secure/angelbroking/market/v1/quote/`,{mode:"FULL",exchangeTokens:{NFO:Oe}},{headers:getHeaders(!0),timeout:2e4});Te.data.status&&Te.data.data?.fetched&&Te.data.data.fetched.forEach(e=>{const t=A[String(e.symbolToken)];if(t){k[t.strike]||(k[t.strike]={});const curOI=parseInt(e.opnInterest||e.openInterest||e.oi||0);const curLTP=parseFloat(e.ltp||e.close||0);const cyc=getStrikeCycleChange(i,t.strike,t.type,curOI,curLTP);k[t.strike][t.type]={ltp:curLTP,oi:curOI,oiChange:cyc.oiChange,oiChangePct:cyc.oiChangePct,ltpChangePct:cyc.ltpChangePct,volume:parseInt(e.tradeVolume||e.volume||0),prevClose:parseFloat(e.close||e.previousClose||0)}}})}catch(ye){log(`OI batch fetch error: ${ye.message}`,"WARN")}}
  const exInfo=getExpiryWeekInfo(i);
  const thMul=exInfo.thresholdMultiplier;
  const O=I.map(e=>({strike:e,isATM:e===S,CE_ltp:k[e]?.CE?.ltp??null,CE_oi:k[e]?.CE?.oi??0,CE_oiChange:k[e]?.CE?.oiChange??0,CE_oiChangePct:k[e]?.CE?.oiChangePct??null,CE_ltpChangePct:k[e]?.CE?.ltpChangePct??null,CE_vol:k[e]?.CE?.volume??0,CE_prevClose:k[e]?.CE?.prevClose??null,PE_ltp:k[e]?.PE?.ltp??null,PE_oi:k[e]?.PE?.oi??0,PE_oiChange:k[e]?.PE?.oiChange??0,PE_oiChangePct:k[e]?.PE?.oiChangePct??null,PE_ltpChangePct:k[e]?.PE?.ltpChangePct??null,PE_vol:k[e]?.PE?.volume??0,PE_prevClose:k[e]?.PE?.prevClose??null})),T=O.reduce((e,t)=>e+(t.CE_oi||0),0),y=O.reduce((e,t)=>e+(t.PE_oi||0),0),w=T>0?parseFloat((y/T).toFixed(3)):null,b=null===w?"NEUTRAL":w>1.3?"BULLISH":w<.7?"BEARISH":"NEUTRAL",_=calcMaxPain(O),F=O.length>1?Math.abs(O[1].strike-O[0].strike):5,R=O.filter(e=>e.strike>S),x=O.filter(e=>e.strike<S),P=O.find(e=>e.strike===S)||{},L=R.map(e=>({strike:e.strike,oi:e.CE_oi,change:e.CE_oiChange})).sort((e,t)=>t.oi-e.oi),D=L[0]||null,$=R.reduce((e,t)=>e+(t.CE_oi||0),0),M=x.map(e=>({strike:e.strike,oi:e.PE_oi,change:e.PE_oiChange})).sort((e,t)=>t.oi-e.oi),U=M[0]||null,v=x.reduce((e,t)=>e+(t.PE_oi||0),0),B=x.map(e=>({strike:e.strike,oi:e.CE_oi,change:e.CE_oiChange})).sort((e,t)=>t.oi-e.oi).reduce((e,t)=>e+(t.oi||0),0),j=B>.3*$,H=R.map(e=>({strike:e.strike,oi:e.PE_oi,change:e.PE_oiChange})).sort((e,t)=>t.oi-e.oi).reduce((e,t)=>e+(t.oi||0),0),V=H>.3*v,W=(T+y)/(2*O.length||1),G=D&&D.oi>1.5*W*thMul,X=U&&U.oi>1.5*W*thMul,K=!D||D.oi<.7*W*thMul,Y=!U||U.oi<.7*W*thMul;let q="NEUTRAL",J="";G&&Y?(q="PE",J=`High CE ceiling (${D?.oi?.toLocaleString("en-IN")}) + weak PE floor = price free to fall`):X&&K?(q="CE",J=`High PE floor (${U?.oi?.toLocaleString("en-IN")}) + weak CE ceiling = price free to rise`):G&&X?(q="AVOID",J="Both sides strong = price trapped = avoid"):(q="NEUTRAL",J="No clear OI dominance");const Z=O.filter(e=>e.strike>=S-2*F&&e.strike<=S+2*F).reduce((e,t)=>e+(t.PE_oiChange||0),0)/4,z=O.filter(e=>e.strike>=S-2*F&&e.strike<=S+2*F).reduce((e,t)=>e+(t.CE_oiChange||0),0)/4,Q=Z>50&&"BEARISH"!==b,ee=z>50&&"BULLISH"!==b,te=(()=>{const e=z>5,t="BULLISH"===b;return e&&!t?{signal:"SHORT_BUILDUP",action:"BUY_PE",note:"Ramesh adding ceiling — bearish"}:e&&t?{signal:"LONG_BUILDUP",action:"CAUTION",note:"Both adding — uncertain"}:e||t?!e&&t?{signal:"SHORT_COVERING",action:"BUY_CE",note:"Ramesh RUNNING — buy CE fast!"}:{signal:"NEUTRAL",action:"WAIT",note:"No clear signal"}:{signal:"LONG_UNWINDING",action:"HOLD_CE",note:"Ramesh booking profit"}})(),ae=(()=>{const e=Z>5,t="BEARISH"===b;return e&&t?{signal:"LONG_BUILDUP",action:"BUY_CE",note:"Suresh adding floor — bullish"}:e&&!t?{signal:"PUT_TRAP",action:"AVOID_PE",note:"⚠️ PUT TRAP! Suresh collecting premium!"}:!e&&t?{signal:"LONG_UNWINDING",action:"HOLD_CE",note:"Suresh booking profit"}:e||t?{signal:"NEUTRAL",action:"WAIT",note:"No clear signal"}:{signal:"PUT_COVERING",action:"BUY_PE",note:"Suresh RUNNING — buy PE fast!"}})();let se="NEUTRAL",ne=0,oe=[];"CE"===q?(ne+=40,se="CE",oe.push(`Formula: ${J}`)):"PE"===q?(ne+=40,se="PE",oe.push(`Formula: ${J}`)):"AVOID"===q&&oe.push("Formula: Both trapped — avoid"),("BUY_CE"===te.action&&"PE"!==se||"BUY_PE"===te.action&&"CE"!==se)&&(ne+=20,oe.push(`CE: ${te.note}`)),("BUY_CE"===ae.action&&"CE"===se||"BUY_PE"===ae.action&&"PE"===se)&&(ne+=20,oe.push(`PE: ${ae.note}`)),"PE"===se&&Q&&(ne-=30,oe.push("⚠️ PUT TRAP risk detected!")),"CE"===se&&ee&&(ne-=30,oe.push("⚠️ CALL TRAP risk detected!")),"CE"===se&&j&&(ne+=20,oe.push("Ramesh trapped below = short covering likely")),"PE"===se&&V&&(ne+=20,oe.push("Suresh trapped above = put covering likely")),ne=Math.max(0,Math.min(100,ne));if(exInfo.isNSEExpiryWeek){oe.push(`⚠️ Expiry week (${exInfo.daysToNSEExpiry}d left) — OI thresholds tighter, gamma elevated`);}
  const re=ne>=70?"STRONG":ne>=50?"MODERATE":ne>=30?"WEAK":"AVOID",ie=R.filter(e=>e.CE_oi>0).sort((e,t)=>e.strike-t.strike)[0]?.strike||null,le=x.filter(e=>e.PE_oi>0).sort((e,t)=>t.strike-e.strike)[0]?.strike||null,ce=L.slice(0,3).map(e=>({strike:e.strike,oi:e.oi,oiChange:e.change,strength:e.oi>2*W?"STRONG":e.oi>W?"MEDIUM":"WEAK"})),ue=M.slice(0,3).map(e=>({strike:e.strike,oi:e.oi,oiChange:e.change,strength:e.oi>2*W?"STRONG":e.oi>W?"MEDIUM":"WEAK"})),pe=O.map(e=>({strike:e.strike,pcr:e.CE_oi>0?parseFloat((e.PE_oi/e.CE_oi).toFixed(2)):null,CE_oi:e.CE_oi,PE_oi:e.PE_oi,CE_change:e.CE_oiChange,PE_change:e.PE_oiChange,position:e.strike>S?"ABOVE":e.strike<S?"BELOW":"ATM",rameshStrength:e.CE_oi>1.5*W?"STRONG":e.CE_oi>.7*W?"MEDIUM":"WEAK",sureshStrength:e.PE_oi>1.5*W?"STRONG":e.PE_oi>.7*W?"MEDIUM":"WEAK"}));
  // Detect gamma blast
  const exInfoForGamma=getExpiryWeekInfo(i);
  // Pass real VIX from cache if available
  const _vixForGamma=VIX_CACHE.data&&VIX_CACHE.data.vix?VIX_CACHE.data.vix:null;
  const _isIndexSym=["NIFTY","BANKNIFTY","FINNIFTY","MIDCPNIFTY","SENSEX","BANKEX"].includes(i);
const gbResult=detectGammaBlast({spotPrice:l,atmStrike:S,atmCeOI:P.CE_oi||0,atmPeOI:P.PE_oi||0,totalCeOI:T,totalPeOI:y},exInfoForGamma,_vixForGamma,_isIndexSym);
  const oiResult={status:!0,symbol:i,expiry:g,atmStrike:S,spotPrice:l,pcr:w,pcrBias:b,maxPain:_,totalCeOI:T,totalPeOI:y,chain:O,nearMaxPain:!!_&&Math.abs(l-_)/l<.01,nearSupport:!!le&&Math.abs(l-le)/l<.005,nearResistance:!!ie&&Math.abs(l-ie)/l<.005,supportStrike:le,resistStrike:ie,ceWalls:ce,peFloors:ue,rameshTrapped:j,sureshTrapped:V,rameshTrappedOI:B,sureshTrappedOI:H,dilipFormula:q,dilipFormulaNote:J,ceSignal:te,peSignal:ae,putTrapRisk:Q,callTrapRisk:ee,oiRecommendation:se,oiScore:ne,oiVerdict:re,oiNotes:oe,strikePCR:pe,atmCeOI:P.CE_oi||0,atmPeOI:P.PE_oi||0,atmPCR:P.CE_oi>0?parseFloat((P.PE_oi/P.CE_oi).toFixed(2)):null,oiBattleBias:"CE"===se?"BULLISH":"PE"===se?"BEARISH":"NEUTRAL",oiBattleSummary:oe,expiryWeek:exInfo.isNSEExpiryWeek,daysToExpiry:exInfo.daysToNSEExpiry,gammaWarning:exInfo.gammaWarning,gammaBlast:gbResult};
  // Save OI snapshot for trend tracking
  // Mahesh confirmation: OI direction + LTP direction at Ramesh wall / Suresh floor
  try{
    const wallStrikeData = D ? O.find(e=>e.strike===D.strike) : null;
    const floorStrikeData = U ? O.find(e=>e.strike===U.strike) : null;
    const wallLtpUp = wallStrikeData && wallStrikeData.CE_ltp!=null && wallStrikeData.CE_prevClose!=null ? wallStrikeData.CE_ltp > wallStrikeData.CE_prevClose : null;
    const floorLtpUp = floorStrikeData && floorStrikeData.PE_ltp!=null && floorStrikeData.PE_prevClose!=null ? floorStrikeData.PE_ltp > floorStrikeData.PE_prevClose : null;
    const wallOiRising = D ? D.change > 0 : null;
    const floorOiRising = U ? U.change > 0 : null;
    let maheshWall = "UNKNOWN", maheshFloor = "UNKNOWN";
    if(wallOiRising===true && wallLtpUp===false) maheshWall = "CONFIRMED_WALL";
    else if(wallOiRising===true && wallLtpUp===true) maheshWall = "WALL_UNDER_PRESSURE";
    else if(wallOiRising===false) maheshWall = "WALL_BREAKING";
    if(floorOiRising===true && floorLtpUp===true) maheshFloor = "CONFIRMED_FLOOR";
    else if(floorOiRising===true && floorLtpUp===false) maheshFloor = "FLOOR_NOT_TRUSTED";
    else if(floorOiRising===false) maheshFloor = "FLOOR_BREAKING";
    oiResult.maheshWall = maheshWall;
    oiResult.maheshFloor = maheshFloor;

    // Dilip's locked 8-case OI+LTP framework (2026-07-24), computed directly from
    // the same raw OI-direction + LTP-direction booleans above -- NOT derived from
    // the maheshWall/maheshFloor string labels, since those use different polarity
    // wording for the same underlying facts. Case numbers only, for NanaLogic module.
    // Call side: 1=sellers win(OI↑LTP↓) 2=buyers win(OI↑LTP↑) 3=unwind(OI↓LTP↓) 4=short-cover(OI↓LTP↑)
    function callCase(oiUp, ltpUp) {
      if (oiUp === null || ltpUp === null) return null;
      if (oiUp && !ltpUp) return 1;
      if (oiUp && ltpUp) return 2;
      if (!oiUp && !ltpUp) return 3;
      return 4;
    }
    // Put side: 5=sellers win(OI↑LTP↓) 6=buyers win(OI↑LTP↑) 7=unwind(OI↓LTP↓) 8=short-cover(OI↓LTP↑)
    function putCase(oiUp, ltpUp) {
      if (oiUp === null || ltpUp === null) return null;
      if (oiUp && !ltpUp) return 5;
      if (oiUp && ltpUp) return 6;
      if (!oiUp && !ltpUp) return 7;
      return 8;
    }
    oiResult.callOiCase = callCase(wallOiRising, wallLtpUp);
    oiResult.putOiCase = putCase(floorOiRising, floorLtpUp);
    // Convenience field for the ATM strike specifically (NanaLogic expects one
    // oiCase per direction check -- caller picks callOiCase or putOiCase by
    // whichever side the price-trigger direction is CE or PE)
  }catch(maheshErr){ log(`Mahesh check skipped: ${maheshErr.message}`,"WARN"); }

  saveOISnapshot(i, oiResult);
  log(`OI ${i}: PCR=${w} OIRec=${se} Score=${ne} Formula=${q} ExpiryWk=${exInfo.isNSEExpiryWeek}`,"INFO");
  t.json(oiResult)}catch(we){const be=we.response?.data?.message||we.message;log(`OI analysis error: ${be}`,"WARN"),t.status(500).json({status:!1,message:be})}})

// Session-candle forward projection (2026-09-28, user request, Research tab only,
// updated same day to use a DYNAMIC real-candle count -- "if I ask at 10:25 u'll
// get 5 real candles, if I ask at 12:50 u'll get 14 real -- helps bcoz all chart
// not always red or green, its mix, u'll get more prediction"): takes however
// many real 15m candles exist today at request time (minimum 3, so available
// ~9:45 AM onward) and projects only the remaining slots to the 3:00 PM candle
// (23 total session slots, 9:15-3:00 PM). Verdict = majority of green vs red
// among the PROJECTED candles only. Reads the SAME today's-candles array
// /market-bias just cached (BIAS_CACHE[symbolToken].todayCandles) -- zero new
// Angel API calls, since Research already calls /signal-analysis (which calls
// /market-bias) right before this. If the cache is somehow empty (bias never
// fetched for this token), returns INSUFFICIENT_DATA rather than fetching itself.
app.post("/candle-projection-session",(e,t)=>{
  const{symbolToken:a,oiVote:v}=e.body||{};
  if(!a)return t.status(400).json({status:!1,message:"symbolToken required"});
  const cached=BIAS_CACHE[a];
  if(!cached||!cached.todayCandles||cached.todayCandles.length<3){
    return t.json({status:!0,candles:[],verdict:"NEUTRAL",greenCount:0,redCount:0,gate:"INSUFFICIENT_DATA",message:"Need at least 3 real 15m candles today (available after ~9:45 AM) -- run Research again once market has been open a bit."});
  }
  // oiVote (2026-09-28, user request): -1..+1 real option-chain writer/buyer
  // bias computed client-side from the same /oi-analysis chain Research already
  // fetched (aggregate CE vs PE oiChangePct across near strikes) -- feeds the
  // projection as a persistent 4th vote alongside EMA/VWAP/momentum.
  const oiVoteNum=typeof v==="number"&&!isNaN(v)?Math.max(-1,Math.min(1,v)):0;
  const result=projectSessionCandles(cached.todayCandles,{vwap:cached.vwap,ema20:cached.ema20,ema50:cached.ema50,atr:cached.atr,volRatio:cached.volRatio,oiVote:oiVoteNum,macdHist:cached.macdHist});
  // realCandles (2026-09-28, user request: "real candle should be real ohlc
  // correct") -- the actual today's OHLC as fetched from Angel One, UNTOUCHED
  // by any projection math, so the Research tab can show exactly what really
  // happened today before showing what's projected. Same array the projection
  // itself reads from (cached.todayCandles), just formatted for display.
  const realCandles=cached.todayCandles.map(r=>({time:r[0],open:parseFloat(r[1]),high:parseFloat(r[2]),low:parseFloat(r[3]),close:parseFloat(r[4]),volume:parseFloat(r[5])||0}));
  t.json({status:!0,realCandles,...result});
});

// Real feature (2026-09-05): added imi:8 -- per user's own research confirming IMI is
// genuinely recommended specifically for intraday options trading (unlike RSI which is
// interday, close-to-prevclose). Weight kept modest (8) since it's a new, unproven-in-
// production factor -- deliberately not weighted as heavily as RSI(10) until its real
// signal quality is observed over live trading days.
// Real fix (2026-09-05): marketBias and supertrend reduced (18->14, 10->8) per user
// question -- with KAMA added today, three separate factors were all substantially
// measuring the same underlying "is this trending" fact (marketBias+supertrend+kama
// was 34/189, 18%), risking a clean-trend stock inflating its score on redundant
// confirmation rather than genuinely independent signals. Reduced combined weight of
// the two original factors to make room for KAMA without overweighting trend overall.
// ══════════════════════════════════════════════════════════════════════════════
// 11-SIGNAL INSTITUTIONAL WIND SCORING SYSTEM — 100 marks total (2026-10-28)
// Replaces legacy 23-factor SIGNAL_WEIGHTS (~290 max) with a clean institutional
// framework. Entry gate: ≥65/100 at 9:40 AM = valid trade.
//
// PRE-MARKET (35 marks):  OI Walls 10 | PCR 8 | VIX 7 | CPR 6 | Futures Basis 4
// OPENING   (15 marks):   ORB 15 (9:40)→6 (10:00)→0 (>10:30) + decay → OI Change
// LIVE      (50 marks):   VWAP 10 | Volume/RVOL 10 | CHOCH 10 | OI Change 15* | CVD 5
// * OI Change absorbs ORB decay: 15 base + up to 8 redistributed from ORB decay
//   = max 23 when ORB fully decays after 10:30; 15 at 9:40 when ORB is worth 15
// ══════════════════════════════════════════════════════════════════════════════
const SIGNAL_WEIGHTS={
  // pre-market
  oiWalls:10, pcr:8, vixSignal:7, cprSignal:6, futuresBasisSignal:4,
  // opening (time-decaying)
  orbSignal:15,
  // live
  vwapSignal:10, volumeRvol:10, chochSignal:10, oiChangeSignal:15, cvdSignal:5
};
const MAX_SCORE=100; // fixed — this system always scores out of 100
function scoreSignal(e,t){
const a="CE"===t,s={};let n=!1,o="";
// Hard block: extreme VIX
if(null!==e.vixValue&&e.vixValue>=30){n=true;o=`India VIX at ${e.vixValue} — extreme panic, avoid directional trades`;}

// ── ORB time-decay: compute effective ORB max FIRST (needed for OI Change max) ──
const _now=new Date(new Date().toLocaleString("en-US",{timeZone:"Asia/Kolkata"}));
const _h=_now.getHours(),_m=_now.getMinutes();
const _minSince930=Math.max(0,(_h-9)*60+(_m-30));
// ORB marks: 15 at 9:40, 6 at 10:00, 0 after 10:30 (linear within windows)
let orbMax=0;
if(_minSince930<=10){orbMax=15;}              // 9:30–9:40 → 15 pts
else if(_minSince930<=30){                    // 9:40–10:00 → 15→6
  orbMax=Math.round(15-((_minSince930-10)/20)*9);
}else if(_minSince930<=60){                   // 10:00–10:30 → 6→0
  orbMax=Math.round(6-((_minSince930-30)/30)*6);
}else{orbMax=0;}                              // after 10:30 → 0
// OI Change absorbs the decay (max 15 base + up to 8 redistributed)
const oiChangeMax=Math.min(23,15+(15-orbMax<=8?15-orbMax:8));

// ── SIGNAL 1: OI Walls (10 pts) ──────────────────────────────────────────────
{const mx=SIGNAL_WEIGHTS.oiWalls;let earned=0,note="";
const ceWalls=e.ceWalls||[],peFloors=e.peFloors||[];
const nearRes=e.nearResistance||false,nearSup=e.nearSupport||false;
const oiRec=e.oiRecommendation||"NEUTRAL";
if(a){// CE: want price near support (PE floor), away from heavy CE wall resistance
  if(nearSup&&peFloors.length>0){earned=mx;note=`Strong PE floor support, OI walls favor CE ✓`;}
  else if(oiRec==="CE"||oiRec==="BULLISH"){earned=Math.round(mx*0.8);note=`OI walls lean bullish ✓`;}
  else if(oiRec==="NEUTRAL"){earned=Math.round(mx*0.5);note="OI walls neutral";}
  else if(nearRes&&ceWalls.length>0){earned=Math.round(mx*0.2);note="CE wall resistance overhead — caution";}
  else{earned=Math.round(mx*0.4);note="OI walls — no strong directional signal";}
}else{// PE: want price near resistance (CE wall), away from heavy PE floor support
  if(nearRes&&ceWalls.length>0){earned=mx;note=`Strong CE wall resistance, OI walls favor PE ✓`;}
  else if(oiRec==="PE"||oiRec==="BEARISH"){earned=Math.round(mx*0.8);note=`OI walls lean bearish ✓`;}
  else if(oiRec==="NEUTRAL"){earned=Math.round(mx*0.5);note="OI walls neutral";}
  else if(nearSup&&peFloors.length>0){earned=Math.round(mx*0.2);note="PE floor support below — caution";}
  else{earned=Math.round(mx*0.4);note="OI walls — no strong directional signal";}
}
s.oiWalls={earned,max:mx,pass:earned>=mx*0.5,note};}

// ── SIGNAL 2: PCR (8 pts) ─────────────────────────────────────────────────────
{const mx=SIGNAL_WEIGHTS.pcr;let earned=0,note="";
const pcr=e.pcr,pcrBias=e.pcrBias||"NEUTRAL";
if(pcr==null){earned=Math.round(mx*0.5);note="PCR unavailable — neutral";}
else if(a){
  "BULLISH"===pcrBias?(earned=mx,note=`PCR ${pcr} — bullish (put writers dominate) ✓`):
  "NEUTRAL"===pcrBias?(earned=Math.round(mx*0.5),note=`PCR ${pcr} — neutral`):
  (earned=0,note=`PCR ${pcr} — bearish, against CE`);
}else{
  "BEARISH"===pcrBias?(earned=mx,note=`PCR ${pcr} — bearish (call writers dominate) ✓`):
  "NEUTRAL"===pcrBias?(earned=Math.round(mx*0.5),note=`PCR ${pcr} — neutral`):
  (earned=0,note=`PCR ${pcr} — bullish, against PE`);
}
s.pcr={earned,max:mx,pass:earned>=mx*0.5,note};}

// ── SIGNAL 3: VIX (7 pts) ─────────────────────────────────────────────────────
{const mx=SIGNAL_WEIGHTS.vixSignal;let earned=0,note="";
const vr=e.vixRegime||"UNKNOWN",vv=e.vixValue;
"VERY_LOW"===vr?(earned=mx,note=`VIX ${vv} — very low, cheap options ✓✓`):
"LOW"===vr?(earned=mx,note=`VIX ${vv} — low, good conditions ✓`):
"NORMAL"===vr?(earned=Math.round(mx*0.7),note=`VIX ${vv} — normal`):
"ELEVATED"===vr?(earned=Math.round(mx*0.4),note=`VIX ${vv} — elevated, options pricey`):
"HIGH"===vr?(earned=Math.round(mx*0.1),note=`VIX ${vv} — high, reduce size`):
"EXTREME"===vr?(earned=0,note=`VIX ${vv} — extreme, hard block (see above)`):
(earned=Math.round(mx*0.5),note="VIX unknown — neutral");
s.vixSignal={earned,max:mx,pass:earned>=mx*0.4,note};}

// ── SIGNAL 4: CPR (6 pts) ─────────────────────────────────────────────────────
{const mx=SIGNAL_WEIGHTS.cprSignal;let earned=0,note="";
const cpr=e.cpr||null;
if(!cpr||!cpr.pivot){earned=Math.round(mx*0.5);note="CPR unavailable — neutral";}
else{
  const pos=cpr.position||"UNKNOWN";
  const narrow=cpr.narrow||false;
  if(a){// CE: want price ABOVE CPR, narrow CPR = trending day
    "ABOVE"===pos&&narrow?(earned=mx,note=`Price above narrow CPR (${cpr.top}) — trending day favors CE ✓✓`):
    "ABOVE"===pos?(earned=Math.round(mx*0.8),note=`Price above CPR (${cpr.top}) ✓`):
    "INSIDE"===pos?(earned=Math.round(mx*0.4),note=`Price inside CPR — consolidating`):
    (earned=0,note=`Price below CPR (${cpr.bot}) — against CE`);
  }else{// PE: want price BELOW CPR
    "BELOW"===pos&&narrow?(earned=mx,note=`Price below narrow CPR (${cpr.bot}) — trending day favors PE ✓✓`):
    "BELOW"===pos?(earned=Math.round(mx*0.8),note=`Price below CPR (${cpr.bot}) ✓`):
    "INSIDE"===pos?(earned=Math.round(mx*0.4),note=`Price inside CPR — consolidating`):
    (earned=0,note=`Price above CPR (${cpr.top}) — against PE`);
  }
}
s.cprSignal={earned,max:mx,pass:earned>=mx*0.5,note};}

// ── SIGNAL 5: Futures Basis (4 pts) ──────────────────────────────────────────
{const mx=SIGNAL_WEIGHTS.futuresBasisSignal;let earned=0,note="";
const fb=e.futuresBasis||null;
if(!fb){earned=Math.round(mx*0.5);note="Futures basis unavailable — neutral";}
else{
  const bias=fb.bias||"FLAT";
  if(a){// CE: premium = bullish institutional positioning
    "PREMIUM"===bias?(earned=mx,note=`Futures premium ₹${fb.basis} (${fb.basisPct}%) — institutions bullish ✓`):
    "FLAT"===bias?(earned=Math.round(mx*0.5),note=`Futures flat basis — neutral`):
    (earned=0,note=`Futures discount ₹${fb.basis} — institutions bearish, against CE`);
  }else{// PE: discount = bearish institutional positioning
    "DISCOUNT"===bias?(earned=mx,note=`Futures discount ₹${fb.basis} (${fb.basisPct}%) — institutions bearish ✓`):
    "FLAT"===bias?(earned=Math.round(mx*0.5),note=`Futures flat basis — neutral`):
    (earned=0,note=`Futures premium ₹${fb.basis} — institutions bullish, against PE`);
  }
}
s.futuresBasisSignal={earned,max:mx,pass:earned>=mx*0.5,note};}

// ── SIGNAL 6: ORB (time-decaying, max orbMax pts) ─────────────────────────────
{const mx=orbMax;let earned=0,note="";
if(mx===0){
  note="ORB window closed (>10:30 AM) — 0 pts, weight shifted to OI Change";
  s.orbSignal={earned:0,max:15,pass:null,note,decayedMax:0};
}else{
  const orbH=a?e.orb_high:null,orbL=!a?e.orb_low:null;
  const orbBreak=a?e.orb_high:e.orb_low;
  const ltp=e.ltp||0;
  if(!orbBreak){
    earned=Math.round(mx*0.3);note=`ORB not confirmed yet (worth up to ${mx}pts now)`;
  }else{
    const broke=a?ltp>orbBreak:ltp<orbBreak;
    const near=a?(ltp>.997*orbBreak&&ltp<=orbBreak):(ltp<1.003*orbBreak&&ltp>=orbBreak);
    broke?(earned=mx,note=`ORB ${a?"breakout":"breakdown"} ✓ (${mx}pts now)`):
    near?(earned=Math.round(mx*0.4),note=`Approaching ORB level (${mx}pts max now)`):
    (earned=0,note=`No ORB ${a?"breakout":"breakdown"}`);
  }
  s.orbSignal={earned,max:mx,pass:earned>=mx*0.5,note,decayedMax:mx};
}}

// ── SIGNAL 7: VWAP (10 pts) ───────────────────────────────────────────────────
{const mx=SIGNAL_WEIGHTS.vwapSignal;let earned=0,note="";
if(e.aboveVwap==null){earned=Math.round(mx*0.5);note="VWAP data unavailable — neutral";}
else{
  const onSide=a?e.aboveVwap:!e.aboveVwap;
  onSide?(earned=mx,note=`Price ${a?"above":"below"} VWAP ✓`):
  (earned=0,note=`Price ${a?"below":"above"} VWAP — against ${t}`);
}
s.vwapSignal={earned,max:mx,pass:earned>=mx*0.5,note};}

// ── SIGNAL 8: Volume/RVOL (10 pts) ────────────────────────────────────────────
{const mx=SIGNAL_WEIGHTS.volumeRvol;let earned=0,note="";
const vr=e.volRatio||1,vpDir=e.volPriceDir||"NEUTRAL",dryUp=e.volDryUp||false;
// Base from RVOL
let base=0;
vr>=2?(base=mx*0.5,note=`RVOL ${vr}x surge ✓✓`):
vr>=1.5?(base=mx*0.4,note=`RVOL ${vr}x strong ✓`):
vr>=1.2?(base=mx*0.3,note=`RVOL ${vr}x above avg`):
vr>=0.8?(base=mx*0.15,note=`RVOL ${vr}x average`):
(base=0,note=`RVOL ${vr}x — thin volume`);
// Direction match bonus
let dirBonus=0;
"MATCH"===vpDir?(dirBonus=mx*0.35,note+=` + price direction confirmed ✓✓`):
"FAKE"===vpDir?(dirBonus=-(mx*0.2),note+=` ⚠️ vol/price mismatch`):0;
// Dry-up penalty
if(dryUp){dirBonus-=mx*0.3;note+=` ⚠️ vol drying up`;}
earned=Math.min(Math.max(Math.round(base+dirBonus),0),mx);
s.volumeRvol={earned,max:mx,pass:earned>=mx*0.4,note};}

// ── SIGNAL 9: CHOCH (10 pts) ──────────────────────────────────────────────────
{const mx=SIGNAL_WEIGHTS.chochSignal;let earned=0,note="";
const choch=e.choch||null;
if(!choch||!choch.detected){
  earned=0;note=choch?.note||"No structure break (CHOCH not detected)";
}else{
  const dirMatch=a?"BULLISH"===choch.direction:"BEARISH"===choch.direction;
  dirMatch?(earned=mx,note=`CHOCH ${choch.direction} at ${choch.breakLevel} ✓✓`):
  (earned=0,note=`CHOCH ${choch.direction} — structure break against ${t}`);
}
s.chochSignal={earned,max:mx,pass:earned>=mx*0.5,note};}

// ── SIGNAL 10: OI Change (15 base + up to 8 redistributed from ORB) ──────────
{const mx=oiChangeMax;let earned=0,note="";
// Use OI trend history + OI momentum from oi-analysis
const oiH=e.oiTrendData;
const hist=oiH?.history;
let oiDir="NEUTRAL";
try{if(hist&&hist.length>=2){
  const latest=hist[hist.length-1],prev=hist[hist.length-2];
  const ceOIDelta=latest.ceOI-prev.ceOI,peOIDelta=latest.peOI-prev.peOI;
  const latestPCR=latest.pcr||0,prevPCR=prev.pcr||0;
  const priceUp=latestPCR<prevPCR;
  if(a){ceOIDelta<0&&priceUp?oiDir="SHORT_COVERING":ceOIDelta>0&&priceUp?oiDir="LONG_BUILDUP":ceOIDelta<0&&!priceUp?oiDir="LONG_UNWINDING":oiDir="SHORT_BUILDUP";}
  else{peOIDelta<0&&!priceUp?oiDir="PUT_COVERING":peOIDelta>0&&!priceUp?oiDir="SHORT_BUILDUP":peOIDelta<0&&priceUp?oiDir="LONG_UNWINDING":oiDir="LONG_BUILDUP";}
}}catch(oe){}
// Also use dilipFormula from OI analysis as confirmation
const df=e.dilipFormula||"NEUTRAL";
const trapped=a?e.putTrapRisk:e.callTrapRisk;
if(trapped){earned=0;note=`⚠️ ${a?"PUT":"CALL"} TRAP risk — OI Change 0`;}
else if(a){
  "SHORT_COVERING"===oiDir||"CE"===df?
    (earned=mx,note=`Short covering + ${df} OI formula ✓✓`):
  "LONG_BUILDUP"===oiDir?
    (earned=Math.round(mx*0.7),note=`Long buildup in CE ✓`):
  "NEUTRAL"===oiDir||"NEUTRAL"===df?
    (earned=Math.round(mx*0.4),note="OI neutral — partial"):
  "LONG_UNWINDING"===oiDir||"BEARISH"===df?
    (earned=0,note="Long unwinding — bearish OI"):
    (earned=Math.round(mx*0.2),note=`OI direction uncertain (${oiDir})`);
}else{
  "PUT_COVERING"===oiDir||"PE"===df?
    (earned=mx,note=`Put covering + ${df} OI formula ✓✓`):
  "SHORT_BUILDUP"===oiDir?
    (earned=Math.round(mx*0.7),note=`Short buildup in PE ✓`):
  "NEUTRAL"===oiDir||"NEUTRAL"===df?
    (earned=Math.round(mx*0.4),note="OI neutral — partial"):
  "LONG_BUILDUP"===oiDir||"BULLISH"===df?
    (earned=0,note="Long buildup — bullish OI against PE"):
    (earned=Math.round(mx*0.2),note=`OI direction uncertain (${oiDir})`);
}
const redistNote=mx>15?` [+${mx-15} from ORB decay]`:"";
s.oiChangeSignal={earned,max:mx,pass:earned>=mx*0.4,note:note+redistNote};}

// ── SIGNAL 11: Pseudo-CVD (5 pts) ─────────────────────────────────────────────
{const mx=SIGNAL_WEIGHTS.cvdSignal;let earned=0,note="";
const cvd=e.pseudoCvd||null;
if(!cvd||cvd.cycleCount<2){
  earned=Math.round(mx*0.5);note=`CVD not ready (${cvd?.cycleCount||0} cycles) — neutral`;
}else{
  const onSide=a?"BUYING"===cvd.bias:"SELLING"===cvd.bias;
  const neutral="NEUTRAL"===cvd.bias;
  onSide?(earned=mx,note=`CVD ${cvd.bias} (cumulative: ${cvd.cumulative>0?"+":""}${cvd.cumulative}, ${cvd.cycleCount} cycles) ✓`):
  neutral?(earned=Math.round(mx*0.5),note=`CVD neutral (${cvd.cycleCount} cycles)`):
  (earned=0,note=`CVD ${cvd.bias} — against ${t}`);
}
s.cvdSignal={earned,max:mx,pass:earned>=mx*0.5,note};}

// ── COMPUTE FINAL SCORE ───────────────────────────────────────────────────────
// Total possible = sum of actual maxes (orbSignal uses decayedMax, oiChangeSignal uses dynamic max)
const totalPossible=
  s.oiWalls.max+s.pcr.max+s.vixSignal.max+s.cprSignal.max+s.futuresBasisSignal.max+
  (s.orbSignal.decayedMax||0)+
  s.vwapSignal.max+s.volumeRvol.max+s.chochSignal.max+s.oiChangeSignal.max+s.cvdSignal.max;
const totalEarned=Object.values(s).reduce((acc,v)=>acc+v.earned,0);
// Always score out of 100 (totalPossible = 100 at 9:40; shifts during day as ORB decays)
let finalScore=totalPossible>0?Math.round(totalEarned/totalPossible*100):0;

// ── CAPS & GATES ──────────────────────────────────────────────────────────────
// OI floor gate: OI Walls + OI Change must reach ≥35% of their combined max
// (prevents purely technical signals with no OI backing from reaching STRONG/MODERATE)
const _oiCatMax=(s.oiWalls?.max||0)+(s.oiChangeSignal?.max||0);
const _oiCatEarned=(s.oiWalls?.earned||0)+(s.oiChangeSignal?.earned||0);
const oiFloorPass=_oiCatMax>0?(_oiCatEarned/_oiCatMax*100)>=35:true;

// Absorption bonus (non-directional, only amplifies confirmed setups)
if(e.absorptionDetected&&finalScore>=50){finalScore=Math.min(100,finalScore+3);}

// Regime cap: TRANSITION → cap at WEAK
if("TRANSITION"===e.regime&&!n&&finalScore>=65){
  finalScore=Math.min(finalScore,64);
}
// Candle confluence cap
if(e.candleConfluence&&"WEAK_CAP"===e.candleConfluence.gate&&!n&&finalScore>=65){
  finalScore=Math.min(finalScore,64);
}

const totalEarnedRounded=parseFloat(totalEarned.toFixed(1));
// Return same shape as old scoreSignal — callers destructure these fields
return{score:finalScore,totalEarned:totalEarnedRounded,totalPossible,breakdown:s,hardBlock:n,hardBlockReason:o,oiFloorPass};}


app.post("/signal-analysis",async(e,t)=>{
  if(!isAuthenticated())return t.status(401).json({status:!1,message:"Not authenticated"});
  // MARKET HOURS GATE
  const ms=marketStatus();
  if(!ms.open){
    return t.status(400).json({status:!1,message:`Market is ${ms.label}. Signal analysis runs only 9:15 AM–3:30 PM IST.`,marketStatus:ms,code:"MARKET_CLOSED"});
  }
  const{symbolToken:a,sym:s,exchange:n="NSE",isIndex:o=!1,spotPrice:r,type:i,bidAskImbalance:imb=null}=e.body;
  try{const[e,o,l,c,u]=await Promise.allSettled([axios.post(`http://localhost:${PORT}/market-bias`,{symbolToken:a,exchange:n,sym:s},{headers:{"Content-Type":"application/json"}}),Promise.resolve({data:FII_DII_CACHE.data||{instBias:"NEUTRAL",fiiNet:0,diiNet:0,fiiBuy:0,fiiSell:0,diiBuy:0,diiSell:0}}),
    Promise.resolve({data:VIX_CACHE.data||{vix:null,regime:"UNKNOWN",premiumBuyable:true,guidance:""}}),
    Promise.resolve({data:NEWS_CACHE.data||{sentiment:"NEUTRAL",sentimentScore:50,geoRisk:0}}),r?axios.post(`http://localhost:${PORT}/oi-analysis`,{symbol:s,spotPrice:r,expiry:getExpiryType(s)},{headers:{"Content-Type":"application/json"}}):Promise.resolve({data:null})]),p="fulfilled"===e.status?e.value.data:{},d="fulfilled"===o.status?o.value.data:{},g="fulfilled"===l.status?l.value.data:{},m="fulfilled"===c.status?c.value.data:{},h="fulfilled"===u.status&&u.value.data?.status?u.value.data:null,S={sym:s,type:i,bidAskImbalance:imb,bias:p.bias||"NEUTRAL",ema20:p.ema20||null,ema50:p.ema50||null,rsi:p.rsi??50,rsiZ:p.rsiZ??0,imi:p.imi??50,kama:p.kama??null,kamaSlope:p.kamaSlope||"UNKNOWN",priceZ:p.priceZ??0,absorptionDetected:p.absorptionDetected||false,adx:p.adx??null,regime:p.regime||"TRANSITION",regimePercentile:p.regimePercentile??null,vwap:p.vwap||null,aboveVwap:p.aboveVwap??null,pdh:p.pdh||null,pdl:p.pdl||null,orb_high:p.orb_high||null,orb_low:p.orb_low||null,cpr:p.cpr||null,futuresBasis:p.futuresBasis||null,choch:p.choch||null,pseudoCvd:p.pseudoCvd||null,volRatio:p.volRatio??1,volPriceDir:p.volPriceDir||"NEUTRAL",volDryUp:p.volDryUp||false,ltp:p.ltp||r||null,macd:p.macd||null,atr:p.atr||null,supertrend:p.supertrend||null,atrStopLong:p.atrStopLong||null,atrStopShort:p.atrStopShort||null,isExpiryDay:p.isExpiryDay||getExpiryWeekInfo(s).isNSEExpiryDay||false,candleConfluence:p.candleConfluence||{score:null,earned:0,max:64,breakdown:{},gate:"INSUFFICIENT_DATA"},candleProjection:p.candleProjection||{projected:null,bias:"NEUTRAL",confidence:0,gate:"INSUFFICIENT_DATA"},instBias:d.instBias||"NEUTRAL",fiiNet:d.fiiNet??0,diiNet:d.diiNet??0,vixValue:g.vix||null,vixRegime:g.regime||"UNKNOWN",premiumBuyable:!1!==g.premiumBuyable,vixGuidance:g.guidance||"",newsSentiment:m.sentiment||"NEUTRAL",newsSentimentScore:m.sentimentScore??50,newsGeoRisk:m.geoRisk??0,pcr:h?.pcr||null,pcrBias:h?.pcrBias||"NEUTRAL",maxPain:h?.maxPain||null,oiSupportStrike:h?.supportStrike||null,oiResistStrike:h?.resistStrike||null,nearMaxPain:h?.nearMaxPain||!1,nearSupport:h?.nearSupport||!1,nearResistance:h?.nearResistance||!1,dilipFormula:h?.dilipFormula||"NEUTRAL",dilipFormulaNote:h?.dilipFormulaNote||"",ceSignal:h?.ceSignal||null,peSignal:h?.peSignal||null,putTrapRisk:h?.putTrapRisk||!1,callTrapRisk:h?.callTrapRisk||!1,oiRecommendation:h?.oiRecommendation||"NEUTRAL",oiScore:h?.oiScore||0,oiVerdict:h?.oiVerdict||"WEAK",oiNotes:h?.oiNotes||[],ceWalls:h?.ceWalls||[],peFloors:h?.peFloors||[],rameshTrapped:h?.rameshTrapped||!1,sureshTrapped:h?.sureshTrapped||!1,oiBattleBias:h?.oiBattleBias||"NEUTRAL",oiBattleSummary:h?.oiBattleSummary||[],gammaBlast:h?.gammaBlast||null,atmCeOI:h?.atmCeOI||0,atmPeOI:h?.atmPeOI||0,atmPCR:h?.atmPCR||null,strikePCR:h?.strikePCR||[],atmStrike:h?.atmStrike||null,oiChain:h?.chain||[]};
  // Attach OI trend history
  const oiTrend=getOITrend(s?.toUpperCase()||"");
  S.oiTrendData=oiTrend;
  // NanaLogic setup check (2026-09-12): now called server-side, inline, BEFORE scoring,
  // so it can genuinely contribute score points via SIGNAL_WEIGHTS.nanaConfirm instead of
  // being a cosmetic badge added after scoring already happened. Uses callOiCase/putOiCase
  // already available on h (the oi-analysis result fetched above in the same Promise.allSettled)
  // -- zero extra OI calls. Candle fetch is a genuinely new call (weekly S/R needs daily bars
  // oi-analysis doesn't provide), kept non-fatal so a candle-fetch failure never blocks scoring.
  // NanaLogic disabled (always 403, not needed)
  S.nanaSetup = null;
  // 11-signal system: scoreSignal now returns oiFloorPass (OI Walls + OI Change ≥35% of their max)
  // Verdict thresholds: STRONG≥75, MODERATE≥65, WEAK≥50, AVOID<50 (2026-10-28)
  const{score:E,totalEarned:f,totalPossible:I,breakdown:N,hardBlock:A,hardBlockReason:k,oiFloorPass}=scoreSignal(S,i);
  let C,O;
  A?(C="BLOCKED",O=k):
  E>=75&&oiFloorPass?(C="STRONG",O="High conviction — trade with normal size"):
  E>=65&&oiFloorPass?(C="MODERATE",O="Good setup — consider half position size"):
  (E>=75||E>=65)?(C="WEAK",O=`Score ${E}% would reach ${E>=75?"STRONG":"MODERATE"} but OI backing too weak (OI Walls+OI Change need ≥35% of their max) — technicals alone aren't enough`):
  E>=50?(C="WEAK",O="Marginal setup — watch, wait for more confirmation"):
  (C="AVOID",O="Poor alignment — skip this signal");
  // Regime cap and candle confluence cap are now handled inside scoreSignal (finalScore already capped).
  // Verdict here uses the already-capped score — no need to re-apply these caps here.
  // (2026-10-28: moved into scoreSignal as part of 11-signal system)
  let T=null,y=null,w=null;if(S.atr&&S.ltp){T="CE"===i?parseFloat((S.ltp-1.5*S.atr).toFixed(2)):parseFloat((S.ltp+1.5*S.atr).toFixed(2)),y="CE"===i?parseFloat((S.ltp+2.5*S.atr).toFixed(2)):parseFloat((S.ltp-2.5*S.atr).toFixed(2));const e=Math.abs(S.ltp-T),t=Math.abs(S.ltp-y);w=e>0?parseFloat((t/e).toFixed(2)):null}const b=Object.entries(N).filter(([,e])=>!1!==e.pass&&e.earned>0).sort((e,t)=>t[1].earned-e[1].earned).slice(0,1).map(([,e])=>e.note.replace(/✓✓|✓|★/g,"").trim()),_=Object.entries(N).filter(([,e])=>!1===e.pass).map(([,e])=>e.note);
  // LOG THE SIGNAL
  const signalId=logSignal(s,i,E,C,S.ltp,N);
  log(`Signal ${s} ${i}: score=${E} verdict=${C} VIX=${S.vixValue} RSI=${S.rsi} bias=${S.bias}`,"INFO");
  (()=>{let safeS={};try{const j=JSON.stringify(S);safeS=JSON.parse(j);}catch(e){Object.keys(S).forEach(k=>{try{JSON.stringify(S[k]);safeS[k]=S[k];}catch(e){}});}t.json({status:!0,sym:s,type:i,score:E,totalEarned:f,totalPossible:I,verdict:C,actionNote:O,hardBlock:A,hardBlockReason:A?k:null,breakdown:N,reasons:b,warnings:_,...safeS,suggestedStop:T,suggestedTarget:y,riskReward:w,signalId,oiTrend,marketStatus:ms});})()}catch(e){log(`signal-analysis error: ${e.message} | ${e.stack?.split('\n')[1]||''}`,"ERR");try{t.status(500).json({status:!1,message:e.message});}catch(re){}}})

app.get("/gainers",async(e,t)=>{if(!isAuthenticated())return t.status(401).json({status:!1,message:"Not authenticated"});try{const a=await axios.get(`${ANGEL_API}/rest/secure/angelbroking/marketData/v1/gainersAndLosers`,{params:e.query,headers:getHeaders(!0),timeout:15e3});t.json(a.data)}catch(e){const a=e.response?.data?.message||e.message;t.status(500).json({status:!1,message:a})}})

// NSE Futures token cache (sym -> {token, expiry}), refreshed per scan cycle if stale
const NSE_FUT_TOKEN_CACHE={};
async function getNSEFuturesToken(sym){
  const now=Date.now();
  if(NSE_FUT_TOKEN_CACHE[sym]&&(now-NSE_FUT_TOKEN_CACHE[sym].ts)<3600000)return NSE_FUT_TOKEN_CACHE[sym].token;
  try{
    await ensureInstruments("NSE futures token");
    const today=new Date();
    const parseExp=e=>{if(!e)return null;const s=String(e).trim().toUpperCase();const m=s.match(/^(\d{1,2})([A-Z]{3})(\d{4})$/);if(m){const mo={JAN:0,FEB:1,MAR:2,APR:3,MAY:4,JUN:5,JUL:6,AUG:7,SEP:8,OCT:9,NOV:10,DEC:11}[m[2]];if(mo!==undefined)return new Date(+m[3],mo,+m[1]);}const d=new Date(e);return isNaN(d)?null:d;};
    const matches=SESSION._instruments.filter(i=>{
      if(i.exch_seg!=="NFO")return false;
      if(!["FUTSTK","FUTIDX"].includes(i.instrumenttype))return false;
      if(!i.name||i.name.toUpperCase()!==sym.toUpperCase())return false;
      const exp=parseExp(i.expiry);
      return exp&&exp>=today;
    }).sort((a,b)=>parseExp(a.expiry)-parseExp(b.expiry));
    if(matches.length){NSE_FUT_TOKEN_CACHE[sym]={token:String(matches[0].token),expiry:matches[0].expiry,ts:now};return NSE_FUT_TOKEN_CACHE[sym].token;}
  }catch(e){log(`getNSEFuturesToken ${sym}: ${e.message}`,"WARN");}
  return null;
}

const MCX_SYMBOLS=["GOLD","SILVER","CRUDEOIL","NATURALGAS","COPPER","ALUMINIUM","ZINC","LEAD","NICKEL"];
async function getMCXTokens(){try{await ensureInstruments("MCX tokens");}catch(e){return log("Instrument master download failed: "+e.message,"WARN"),{}}const e=new Date,t={JAN:0,FEB:1,MAR:2,APR:3,MAY:4,JUN:5,JUL:6,AUG:7,SEP:8,OCT:9,NOV:10,DEC:11};function a(e){if(!e)return null;const a=String(e).trim().toUpperCase(),s=a.match(/^(\d{1,2})([A-Z]{3})(\d{4})$/);if(s){const e=t[s[2]];if(void 0!==e)return new Date(+s[3],e,+s[1])}const n=a.match(/^(\d{4})(\d{2})(\d{2})$/);if(n)return new Date(+n[1],+n[2]-1,+n[3]);const o=a.match(/^(\d{4})-(\d{2})-(\d{2})$/);if(o)return new Date(+o[1],+o[2]-1,+o[3]);const r=new Date(e);return isNaN(r)?null:r}const s={};for(const t of MCX_SYMBOLS){const n=SESSION._instruments.filter(s=>{if("MCX"!==s.exch_seg)return!1;if(!s.name||s.name.toUpperCase()!==t)return!1;if("FUTCOM"!==s.instrumenttype)return!1;const n=a(s.expiry);return n&&n>=e}).sort((e,t)=>a(e.expiry)-a(t.expiry));n.length>0&&(s[t]=n[0].token,log(`MCX ${t}: token ${n[0].token} exp ${n[0].expiry}`,"INFO"))}return s}

app.get("/mcx",async(e,t)=>{if(!isAuthenticated())return t.status(401).json({status:!1,message:"Not authenticated"});try{const e=await getMCXTokens(),a=Object.values(e);if(!a.length)return t.json({status:!1,message:"Could not resolve MCX tokens from instrument master"});const s=(await axios.post(`${ANGEL_API}/rest/secure/angelbroking/market/v1/quote/`,{mode:"FULL",exchangeTokens:{MCX:a}},{headers:getHeaders(!0),timeout:15e3})).data;if(s.status&&s.data?.fetched){const a={};return s.data.fetched.forEach(t=>{const s=Object.keys(e).find(a=>String(e[a])===String(t.symbolToken));if(s){const e=parseFloat(t.ltp||0),n=parseFloat(t.close||0);a[s]={ltp:e,open:parseFloat(t.open||0),high:parseFloat(t.high||0),low:parseFloat(t.low||0),close:n,change:e-n,changePct:n>0?((e-n)/n*100).toFixed(2):"0.00",tradingSymbol:t.tradingSymbol||s}}}),t.json({status:!0,data:a})}t.json({status:!1,message:s.message||"No MCX data returned"})}catch(e){const a=e.response?.data?.message||e.message;t.status(500).json({status:!1,message:a})}})

app.get("/pcr",async(e,t)=>{if(!isAuthenticated())return t.status(401).json({status:!1,message:"Not authenticated"});try{const e=await axios.get(`${ANGEL_API}/rest/secure/angelbroking/market/v1/putCallRatio`,{headers:getHeaders(!0),timeout:15e3});t.json(e.data)}catch(e){const a=e.response?.data?.message||e.message;t.status(500).json({status:!1,message:a})}})

app.post("/option-ltp",async(e,t)=>{if(!isAuthenticated())return t.status(401).json({status:!1,message:"Not authenticated"});const{symbol:a,strike:s,type:n,expiry:o}=e.body;if(!a||!s||!n)return t.status(400).json({status:!1,message:"symbol, strike, type required"});try{await ensureInstruments("option-ltp");const i={JAN:0,FEB:1,MAR:2,APR:3,MAY:4,JUN:5,JUL:6,AUG:7,SEP:8,OCT:9,NOV:10,DEC:11};function r(e){if(!e)return null;const t=String(e).trim().toUpperCase(),a=t.match(/^(\d{1,2})([A-Z]{3})(\d{4})$/);if(a){const e=i[a[2]];if(void 0!==e)return new Date(+a[3],e,+a[1])}const s=t.match(/^(\d{4})(\d{2})(\d{2})$/);if(s)return new Date(+s[1],+s[2]-1,+s[3]);const n=t.match(/^(\d{4})-(\d{2})-(\d{2})$/);if(n)return new Date(+n[1],+n[2]-1,+n[3]);const o=t.match(/^(\d{2})-(\d{2})-(\d{4})$/);if(o)return new Date(+o[3],+o[2]-1,+o[1]);const r=new Date(e);return isNaN(r)?null:r}const l=a.toUpperCase(),c=n.toUpperCase(),u=parseFloat(s),p=new Date,d=SESSION._instruments.filter(e=>{if("NFO"!==e.exch_seg)return!1;if(!e.instrumenttype?.includes("OPT"))return!1;const t=r(e.expiry);if(!t)return!1;const _tLtp=new Date(t);_tLtp.setHours(15,30,0,0);if(_tLtp<p)return!1;const a=Math.round(parseFloat(e.strike));if(!(a===Math.round(100*u)||a===Math.round(u)))return!1;if(!e.symbol?.toUpperCase().endsWith(c))return!1;if(e.name?.toUpperCase()===l)return!0;const s=e.symbol.toUpperCase();return!!(s.startsWith(l)&&s.length>l.length&&/\d/.test(s[l.length]))});if(!d.length)return t.json({status:!1,message:`No NFO instrument for ${l} ${s} ${c}`});const g=d.map(e=>({...e,_exp:r(e.expiry)})).filter(e=>e._exp).sort((e,t)=>e._exp-t._exp);let m;if("MONTHLY"===o){const E=p.getMonth(),f=p.getFullYear(),I=g.filter(e=>e._exp.getMonth()===E&&e._exp.getFullYear()===f);m=I[I.length-1]||g[g.length-1]}else if("NEXT_MONTH"===o){const nm=(p.getMonth()+1)%12,ny=p.getMonth()===11?p.getFullYear()+1:p.getFullYear(),nf=g.filter(e=>e._exp.getMonth()===nm&&e._exp.getFullYear()===ny);m=nf[nf.length-1]||g[1]||g[0]}else m="NEXT"===o&&g[1]||g[0];if(!m)return t.json({status:!1,message:`No valid expiry for ${l} ${s} ${c}`});log(`Option-LTP token: ${m.symbol} (${m.token})`,"INFO"),await angelRateLimit();const h=(await axios.post(`${ANGEL_API}/rest/secure/angelbroking/market/v1/quote/`,{mode:"LTP",exchangeTokens:{NFO:[String(m.token)]}},{headers:getHeaders(!0),timeout:15e3})).data;if(h.status&&h.data?.fetched?.length){const N=h.data.fetched[0],A=parseFloat(N.ltp||0)>0?parseFloat(N.ltp):parseFloat(N.close||0);return log(`✅ Option LTP: ${m.symbol} = ₹${A}`,"OK"),t.json({status:!0,ltp:A,symbolToken:m.token,tradingSymbol:m.symbol,expiry:m.expiry})}return t.json({status:!1,message:"LTP fetch returned no data"})}catch(k){const C=k.response?.data?.message||k.message;log(`Option LTP error: ${C}`,"WARN"),t.status(500).json({status:!1,message:C})}})

// ═══════════════════════════════════════════════════════
// LIVE TRADE PRICES — batch LTP for all open paper trades
// POST /live-trade-prices
// Body: { trades: [{symbol, strike, type}] }
// Returns: { status:true, prices: {"NBCC_109_CE": 4.25, ...} }
// ═══════════════════════════════════════════════════════
app.post("/live-trade-prices",async(req,res)=>{
  if(!isAuthenticated())return res.status(401).json({status:false,message:"Not authenticated"});
  const{trades}=req.body;
  if(!trades||!trades.length)return res.json({status:true,prices:{}});
  try{
    await ensureInstruments("live trade prices");
    const MONTHS={JAN:0,FEB:1,MAR:2,APR:3,MAY:4,JUN:5,JUL:6,AUG:7,SEP:8,OCT:9,NOV:10,DEC:11};
    function parseExp(e){if(!e)return null;const s=String(e).trim().toUpperCase();const m=s.match(/^(\d{1,2})([A-Z]{3})(\d{4})$/);if(m&&MONTHS[m[2]]!==undefined)return new Date(+m[3],MONTHS[m[2]],+m[1]);const d=new Date(e);return isNaN(d)?null:d;}
    const tokenMap={};const tokenToKey={};const now=new Date();
    for(const trade of trades){
      const sym=(trade.symbol||"").toUpperCase();
      const strike=parseFloat(trade.strike);
      const type=(trade.type||"CE").toUpperCase();
      const key=`${sym}_${strike}_${type}`;
      const matches=SESSION._instruments.filter(inst=>{
        if(inst.exch_seg!=="NFO")return false;
        if(!inst.instrumenttype?.includes("OPT"))return false;
        const exp=parseExp(inst.expiry);if(!exp)return false;const _expEnd=new Date(exp);_expEnd.setHours(15,30,0,0);if(_expEnd<now)return false;
        const is=Math.round(parseFloat(inst.strike));
        if(!(is===Math.round(100*strike)||is===Math.round(strike)))return false;
        if(!inst.symbol?.toUpperCase().endsWith(type))return false;
        if(inst.name?.toUpperCase()===sym)return true;
        const s2=inst.symbol.toUpperCase();
        return s2.startsWith(sym)&&s2.length>sym.length&&/\d/.test(s2[sym.length]);
      });
      if(!matches.length){log(`live-trade-prices: no instrument for ${key}`,"WARN");continue;}
      const sorted=matches.map(i=>({...i,_exp:parseExp(i.expiry)})).filter(i=>i._exp).sort((a,b)=>a._exp-b._exp);
      // Match same expiry logic as getExpiryType: if dte<0 use next month, else current month
      const nowIST=new Date(new Date().toLocaleString('en-US',{timeZone:'Asia/Kolkata'}));
      function lastTueOf2(yr,mn){const last=new Date(yr,mn,0);const diff=last.getDay()>=2?last.getDay()-2:last.getDay()+5;last.setDate(last.getDate()-diff);last.setHours(0,0,0,0);return last;}
      const todayMid2=new Date(nowIST.getFullYear(),nowIST.getMonth(),nowIST.getDate());
      const curLastTue2=lastTueOf2(nowIST.getFullYear(),nowIST.getMonth()+1);
      const dte2=Math.round((curLastTue2-todayMid2)/86400000);
      let best;
      // Indices use current month till expiry day; stocks switch 5 days before
      // NIFTY: always nearest contract (weekly) — sorted[0]
      // BANKNIFTY/FINNIFTY/MIDCPNIFTY: current month till expiry passed (dte<0)
      // STOCKS: next month 5 days before expiry (dte<=5)
      const _NIFTY_IDXLIST=["BANKNIFTY","FINNIFTY","MIDCPNIFTY"];
      if(sym==="NIFTY"){
        best=sorted[0]; // always nearest weekly contract
      } else if(_NIFTY_IDXLIST.includes(sym)){
        if(dte2<0){
          const nm=(nowIST.getMonth()+1)%12;const ny=nowIST.getMonth()===11?nowIST.getFullYear()+1:nowIST.getFullYear();
          const nextMonthOpts=sorted.filter(i=>i._exp.getMonth()===nm&&i._exp.getFullYear()===ny);
          best=nextMonthOpts[nextMonthOpts.length-1]||sorted[0];
        } else {
          const cm=nowIST.getMonth();const cy=nowIST.getFullYear();
          const curMonthOpts=sorted.filter(i=>i._exp.getMonth()===cm&&i._exp.getFullYear()===cy);
          best=curMonthOpts[curMonthOpts.length-1]||sorted[0];
        }
      } else {
        // STOCKS — next month 5 days before
        if(dte2<=5){
          const nm=(nowIST.getMonth()+1)%12;const ny=nowIST.getMonth()===11?nowIST.getFullYear()+1:nowIST.getFullYear();
          const nextMonthOpts=sorted.filter(i=>i._exp.getMonth()===nm&&i._exp.getFullYear()===ny);
          best=nextMonthOpts[nextMonthOpts.length-1]||sorted[sorted.length-1]||sorted[0];
        } else {
          const cm=nowIST.getMonth();const cy=nowIST.getFullYear();
          const curMonthOpts=sorted.filter(i=>i._exp.getMonth()===cm&&i._exp.getFullYear()===cy);
          best=curMonthOpts[curMonthOpts.length-1]||sorted[0];
        }
      }
      tokenMap[key]=String(best.token);
      tokenToKey[String(best.token)]=key;
    }
    const tokens=Object.values(tokenMap);
    if(!tokens.length)return res.json({status:true,prices:{}});
    const prices={};const BATCH=50;
    for(let i=0;i<tokens.length;i+=BATCH){
      const batch=tokens.slice(i,i+BATCH);
      try{
        await angelRateLimit();
        const r=await axios.post(`${ANGEL_API}/rest/secure/angelbroking/market/v1/quote/`,{mode:"LTP",exchangeTokens:{NFO:batch}},{headers:getHeaders(true),timeout:15000});
        if(r.data.status&&r.data.data?.fetched){
          r.data.data.fetched.forEach(f=>{
            const key=tokenToKey[String(f.symbolToken)];
            if(key){const ltp=parseFloat(f.ltp||0)>0?parseFloat(f.ltp):parseFloat(f.close||0);prices[key]=ltp;}
          });
        }
      }catch(bErr){log(`live-trade-prices batch error: ${bErr.message}`,"WARN");}
    }
    log(`live-trade-prices: fetched ${Object.keys(prices).length}/${trades.length}`,"OK");
    res.json({status:true,prices});
  }catch(err){log(`live-trade-prices error: ${err.message}`,"ERR");res.status(500).json({status:false,message:err.message});}
});

app.post("/option-chain",async(e,t)=>{if(!isAuthenticated())return t.status(401).json({status:!1,message:"Not authenticated"});const{symbol:a,spotPrice:s,expiry:n,depth:o=5}=e.body;if(!a||!s)return t.status(400).json({status:!1,message:"symbol and spotPrice required"});try{await ensureInstruments("option-chain");const i=a.toUpperCase(),l=parseFloat(s),c=new Date,u={JAN:0,FEB:1,MAR:2,APR:3,MAY:4,JUN:5,JUL:6,AUG:7,SEP:8,OCT:9,NOV:10,DEC:11};function r(e){if(!e)return null;const t=String(e).trim().toUpperCase(),a=t.match(/^(\d{1,2})([A-Z]{3})(\d{4})$/);if(a){const e=u[a[2]];if(void 0!==e)return new Date(+a[3],e,+a[1])}const s=t.match(/^(\d{4})(\d{2})(\d{2})$/);if(s)return new Date(+s[1],+s[2]-1,+s[3]);const n=t.match(/^(\d{4})-(\d{2})-(\d{2})$/);if(n)return new Date(+n[1],+n[2]-1,+n[3]);const o=t.match(/^(\d{2})-(\d{2})-(\d{4})$/);if(o)return new Date(+o[3],+o[2]-1,+o[1]);const r=new Date(e);return isNaN(r)?null:r}const p=SESSION._instruments.filter(e=>{if("NFO"!==e.exch_seg)return!1;if(!e.instrumenttype||!e.instrumenttype.includes("OPT"))return!1;const t=r(e.expiry);if(!t||t<c)return!1;if(e.name&&e.name.toUpperCase()===i)return!0;if(e.symbol){const t=e.symbol.toUpperCase();if(t.startsWith(i)&&t.length>i.length&&/\d/.test(t[i.length]))return!0}return!1});if(0===p.length)return log(`No NFO options found for ${i} (checked ${SESSION._instruments?.length} instruments)`,"WARN"),t.json({status:!1,message:`No NFO options found for ${i}`});log(`Option chain ${i}: ${p.length} options matched`,"INFO");const d=[...new Set(p.map(e=>e.expiry))].map(e=>({raw:e,date:r(e)})).filter(e=>e.date&&e.date>=c).sort((e,t)=>e.date-t.date);if(!d.length)return t.json({status:!1,message:`No valid future expiries for ${i}`});let g;if("MONTHLY"===n){const b=c.getMonth(),_=c.getFullYear(),F=d.filter(e=>e.date.getMonth()===b&&e.date.getFullYear()===_);g=F.length?F[F.length-1]:d[0]}else if("NEXT_MONTH"===n){const R=(c.getMonth()+1)%12,x=11===c.getMonth()?c.getFullYear()+1:c.getFullYear(),P=d.filter(e=>e.date.getMonth()===R&&e.date.getFullYear()===x);g=P.length?P[P.length-1]:d[1]||d[0]}else g="NEXT"===n&&d[1]||d[0];const m=g.raw,h=p.filter(e=>e.expiry===m),S=[...new Set(h.map(e=>Math.round(parseFloat(e.strike)/100)))].filter(e=>e>0).sort((e,t)=>e-t);if(0===S.length)return t.json({status:!1,message:`No strikes found for ${i} expiry ${m}`});const E=S.reduce((e,t)=>Math.abs(t-l)<Math.abs(e-l)?t:e,S[0]),f=S.indexOf(E),I=Math.max(0,f-o),N=Math.min(S.length-1,f+o),A=S.slice(I,N+1),k=[],C={};for(const L of A){const D=Math.round(100*L),$=h.filter(e=>Math.round(parseFloat(e.strike))===D&&e.symbol?.toUpperCase().endsWith("CE")),M=h.filter(e=>Math.round(parseFloat(e.strike))===D&&e.symbol?.toUpperCase().endsWith("PE")),U=$[0],v=M[0];C[L]={CE_token:U?.token??null,PE_token:v?.token??null,CE_sym:U?.symbol??null,PE_sym:v?.symbol??null},U?.token&&k.push(String(U.token)),v?.token&&k.push(String(v.token))}if(log(`Option chain ${i}: expiry=${m}, ATM=${E}, strikes=${A.length}, tokens=${k.length}`,"INFO"),0===k.length)return t.json({status:!1,message:`No tokens found for ${i} — check instrument name matching`});const O={},T=50;for(let B=0;B<k.length;B+=T){const j=k.slice(B,B+T);try{const H=await axios.post(`${ANGEL_API}/rest/secure/angelbroking/market/v1/quote/`,{mode:"LTP",exchangeTokens:{NFO:j}},{headers:getHeaders(!0),timeout:2e4});H.data.status&&H.data.data?.fetched&&H.data.data.fetched.forEach(e=>{const t=parseFloat(e.ltp||0);parseFloat(e.close||0);if(t>0)O[String(e.symbolToken)]=t;else{const t=parseFloat(e.close||0);t>0&&(O[String(e.symbolToken)]=t)}})}catch(V){log(`LTP batch failed: ${V.message}`,"WARN")}}const y=A.map(e=>{const t=C[e];return{strike:e,isATM:e===E,CE_ltp:t.CE_token?O[String(t.CE_token)]??null:null,PE_ltp:t.PE_token?O[String(t.PE_token)]??null:null,CE_token:t.CE_token,PE_token:t.PE_token,CE_sym:t.CE_sym,PE_sym:t.PE_sym}});return log(`✅ ${i}: ATM=${E}, ltps=${Object.keys(O).length}/${k.length} fetched`,"OK"),t.json({status:!0,symbol:i,spotPrice:l,atmStrike:E,expiry:m,strikes:y})}catch(W){const G=W.response?.data?.message||W.message;log(`Option chain error ${a}: ${G}`,"WARN"),t.status(500).json({status:!1,message:G})}})

app.post("/refresh",async(e,t)=>{if(!SESSION.refreshToken)return t.json({status:!1,message:"No refresh token available"});try{const e=await axios.post(`${ANGEL_API}/rest/secure/angelbroking/jwt/v1/generateTokens`,{refreshToken:SESSION.refreshToken},{headers:getHeaders(!0),timeout:15e3});if(!0===e.data.status&&e.data.data)return SESSION.jwtToken=e.data.data.jwtToken,SESSION.refreshToken=e.data.data.refreshToken,SESSION.expiresAt=Date.now()+288e5,log("Token refreshed","OK"),t.json({status:!0,message:"Token refreshed"});t.json({status:!1,message:"Token refresh failed"})}catch(e){const a=e.response?.data?.message||e.message;t.status(500).json({status:!1,message:a})}})

// Auto-reset NSE cookie every 90 minutes so FII/DII + VIX never go stale
setInterval(()=>{
  NSE_COOKIE="";
  log("NSE session cookie reset — will refresh on next FII/DII or VIX fetch","INFO");
},54e5); // 90 minutes

setInterval(async()=>{if(!SESSION.refreshToken||!SESSION.jwtToken)return;const e=(SESSION.expiresAt-Date.now())/36e5;if(e>0&&e<1){log("Auto-refreshing JWT token...","INFO");try{const e=await axios.post(`${ANGEL_API}/rest/secure/angelbroking/jwt/v1/generateTokens`,{refreshToken:SESSION.refreshToken},{headers:getHeaders(!0),timeout:15e3});!0===e.data.status&&e.data.data&&(SESSION.jwtToken=e.data.data.jwtToken,SESSION.refreshToken=e.data.data.refreshToken,SESSION.expiresAt=Date.now()+288e5,log("Token auto-refreshed ✅","OK"))}catch(e){log(`Auto-refresh failed: ${e.message}`,"ERR")}}},18e5)

let NEWS_CACHE={data:null,fetchTime:0};
app.get("/news-sentiment",async(e,t)=>{if(NEWS_CACHE.data&&Date.now()-NEWS_CACHE.fetchTime<3e5)return t.json(NEWS_CACHE.data);try{const e=["https://economictimes.indiatimes.com/markets/rssfeeds/1977021501.cms","https://www.moneycontrol.com/rss/marketsindia.xml","https://feeds.feedburner.com/ndtvprofit-latest"],a=await Promise.allSettled(e.map(e=>axios.get(e,{timeout:5e3,responseType:"text"}))),s=[];a.forEach(e=>{if("fulfilled"===e.status){(e.value.data.match(/<title><!\[CDATA\[(.*?)\]\]><\/title>|<title>(.*?)<\/title>/g)||[]).slice(1,15).forEach(e=>{const t=e.replace(/<[^>]+>/g,"").replace(/<!\[CDATA\[|\]\]>/g,"").trim();t.length>10&&s.push(t)})}});const n=["surge","rally","gain","rise","record","high","strong","growth","profit","beat","positive","boost","upgrade","buy","bull","recovery","jump","soar","outperform","breakout","upside","optimism","inflow","fii buying","dii buying","rate cut","gdp growth","export rise","earnings beat","dividend","buyback","expansion","order win"],o=["fall","drop","crash","decline","loss","weak","sell","bear","down","cut","risk","war","tension","crisis","inflation","recession","sanction","tariff","geopolit","slump","outflow","fii selling","rate hike","default","bankruptcy","miss","downgrade","concern","slowdown","contraction","profit warning","layoff","strike","ban"],r=["war","conflict","sanction","tariff","geopolit","tension","attack","israel","iran","ukraine","russia","china","taiwan","missile","oil price","crude","middle east","pakistan","border","ceasefire","nato","nuclear","terror","airstrike","trade war","us tariff","trump tariff","embargo","blockade","escalation"];let i=0,l=0,c=0;s.forEach(e=>{const t=e.toLowerCase();n.forEach(e=>{t.includes(e)&&i++}),o.forEach(e=>{t.includes(e)&&l++}),r.forEach(e=>{t.includes(e)&&c++})});const u=i+l||1,p=i>l?"BULLISH":l>i?"BEARISH":"NEUTRAL",d=Math.round(i/u*100),g={status:!0,sentiment:p,sentimentScore:d,geoRisk:c,bullScore:i,bearScore:l,headlineCount:s.length,topHeadlines:s.slice(0,5),fetchTime:(new Date).toLocaleTimeString("en-IN")};NEWS_CACHE={data:g,fetchTime:Date.now()},log(`News: ${p} (${d}%) · GeoRisk: ${c}`,"INFO"),t.json(g)}catch(e){t.json({status:!1,message:e.message,sentiment:"NEUTRAL",sentimentScore:50,geoRisk:0})}})

app.post("/resolve-tokens",async(e,t)=>{try{await ensureInstruments("resolve-tokens");const a=(e.body.symbols||[]).map(e=>e.toUpperCase()),s={};for(const e of a){const t=SESSION._instruments.find(t=>"NSE"===t.exch_seg&&(t.symbol===e+"-EQ"||t.symbol===e||t.name===e)&&t.token);t&&(s[e]=String(t.token))}log("Token resolution: "+Object.keys(s).length+" resolved","INFO"),t.json({status:!0,tokens:s})}catch(e){t.status(500).json({status:!1,message:e.message})}})

app.get("/fno-stock-list",async(req,res)=>{
  try{
    await ensureInstruments("F&O list");
    const now=new Date();
    const INDICES=["NIFTY","BANKNIFTY","FINNIFTY","MIDCPNIFTY","SENSEX","BANKEX"];
    // Get unique stock names with future NFO options
    const fnoSet=new Set();
    SESSION._instruments.forEach(inst=>{
      if(inst.exch_seg!=="NFO")return;
      if(!inst.instrumenttype||!inst.instrumenttype.includes("OPT"))return;
      const name=(inst.name||"").toUpperCase();
      if(!name||INDICES.includes(name))return;
      const exp=inst.expiry?new Date(inst.expiry):null;
      if(exp&&exp>now)fnoSet.add(name);
    });
    // Build NSE token map for EQ segment
    const nseTokenMap={};
    SESSION._instruments.forEach(inst=>{
      if(inst.exch_seg!=="NSE")return;
      const sym=(inst.symbol||"").replace(/-EQ$/i,"").toUpperCase();
      if(sym&&inst.token&&!nseTokenMap[sym])nseTokenMap[sym]=String(inst.token);
    });
    // Build lot size map from NSE FUT segment
    const lotMap={};
    SESSION._instruments.forEach(inst=>{
      if(inst.exch_seg!=="NFO")return;
      if(!inst.instrumenttype||!inst.instrumenttype.includes("FUT"))return;
      const name=(inst.name||"").toUpperCase();
      if(name&&inst.lotsize&&!lotMap[name])lotMap[name]=parseInt(inst.lotsize)||1;
    });
    const stocks=Array.from(fnoSet).map(sym=>({
      sym,
      token:nseTokenMap[sym]||null,
      lot:lotMap[sym]||1
    }));
    log("F&O stock list derived: "+stocks.length+" stocks with tokens","OK");
    res.json({status:true,stocks,count:stocks.length,cached:false});
  }catch(e){
    log("fno-stock-list error: "+e.message,"WARN");
    res.status(500).json({status:false,message:e.message});
  }
});

app.get("/token-list",async(e,t)=>{try{await ensureInstruments("token list");const e={};SESSION._instruments.forEach(t=>{if("NSE"!==t.exch_seg)return;const a=(t.symbol||"").replace("-EQ","").toUpperCase();e[a]||(e[a]=String(t.token))}),log("Token list served: "+Object.keys(e).length+" NSE symbols","INFO"),t.json({status:!0,tokens:e,count:Object.keys(e).length})}catch(e){log("token-list error: "+e.message,"WARN"),t.status(500).json({status:!1,message:e.message})}})


// ─── AUTO SERVER-SIDE SCAN (additive, does not touch existing scan/login code) ───
const AUTOSCAN_STOCKS_FALLBACK = [{sym:"360ONE",token:"13061",lot:500},{sym:"ABB",token:"13",lot:125},{sym:"ABCAPITAL",token:"21614",lot:3100},{sym:"ADANIENSOL",token:"10217",lot:675},{sym:"ADANIENT",token:"25",lot:309},{sym:"ADANIGREEN",token:"3563",lot:600},{sym:"ADANIPORTS",token:"15083",lot:475},{sym:"ADANIPOWER",token:"17388",lot:3550},{sym:"ALKEM",token:"11703",lot:125},{sym:"AMBER",token:"1185",lot:100},{sym:"AMBUJACEM",token:"1270",lot:1050},{sym:"ANGELONE",token:"324",lot:2500},{sym:"APLAPOLLO",token:"25780",lot:350},{sym:"APOLLOHOSP",token:"157",lot:125},{sym:"ASHOKLEY",token:"212",lot:5000},{sym:"ASIANPAINT",token:"236",lot:250},{sym:"ASTRAL",token:"14418",lot:425},{sym:"AUBANK",token:"21238",lot:1000},{sym:"AUROPHARMA",token:"275",lot:550},{sym:"AXISBANK",token:"5900",lot:625},{sym:"BAJAJ-AUTO",token:"16669",lot:75},{sym:"BAJAJFINSV",token:"16675",lot:250},{sym:"BAJAJHLDNG",token:"305",lot:50},{sym:"BAJFINANCE",token:"317",lot:750},{sym:"BANDHANBNK",token:"2263",lot:3600},{sym:"BANKBARODA",token:"4668",lot:2925},{sym:"BANKINDIA",token:"4745",lot:5200},{sym:"BDL",token:"2144",lot:350},{sym:"BEL",token:"383",lot:1425},{sym:"BHARATFORG",token:"422",lot:500},{sym:"BHARTIARTL",token:"10604",lot:475},{sym:"BHEL",token:"438",lot:2625},{sym:"BIOCON",token:"11373",lot:2500},{sym:"BLUESTARCO",token:"8311",lot:325},{sym:"BOSCHLTD",token:"2181",lot:25},{sym:"BPCL",token:"526",lot:1975},{sym:"BRITANNIA",token:"547",lot:125},{sym:"BSE",token:"19585",lot:375},{sym:"CAMS",token:"342",lot:750},{sym:"CANBK",token:"10794",lot:6750},{sym:"CDSL",token:"21174",lot:475},{sym:"CGPOWER",token:"760",lot:850},{sym:"CHOLAFIN",token:"19257",lot:625},{sym:"CIPLA",token:"694",lot:375},{sym:"COALINDIA",token:"20374",lot:1350},{sym:"COCHINSHIP",token:"21508",lot:400},{sym:"COFORGE",token:"11543",lot:375},{sym:"COLPAL",token:"15141",lot:225},{sym:"CONCOR",token:"4749",lot:1250},{sym:"CROMPTON",token:"17094",lot:1800},{sym:"CUMMINSIND",token:"1901",lot:200},{sym:"DABUR",token:"772",lot:1250},{sym:"DALBHARAT",token:"8075",lot:325},{sym:"DELHIVERY",token:"9599",lot:2075},{sym:"DIVISLAB",token:"10940",lot:100},{sym:"DIXON",token:"21690",lot:50},{sym:"DLF",token:"14732",lot:825},{sym:"DMART",token:"19913",lot:150},{sym:"DRREDDY",token:"881",lot:625},{sym:"EICHERMOT",token:"910",lot:100},{sym:"ETERNAL",token:"5097",lot:2425},{sym:"EXIDEIND",token:"676",lot:1800},{sym:"FEDERALBNK",token:"1023",lot:2500},{sym:"FORCEMOT",token:"11573",lot:25},{sym:"FORTIS",token:"14592",lot:775},{sym:"GAIL",token:"4717",lot:3150},{sym:"GLENMARK",token:"7406",lot:375},{sym:"GMRAIRPORT",token:"13528",lot:6975},{sym:"GODFRYPHLP",token:"1181",lot:275},{sym:"GODREJCP",token:"10099",lot:500},{sym:"GODREJPROP",token:"17875",lot:275},{sym:"GRASIM",token:"1232",lot:250},{sym:"HAL",token:"2303",lot:150},{sym:"HAVELLS",token:"9819",lot:500},{sym:"HCLTECH",token:"7229",lot:350},{sym:"HDFCAMC",token:"4244",lot:300},{sym:"HDFCBANK",token:"1333",lot:550},{sym:"HDFCLIFE",token:"467",lot:1100},{sym:"HEROMOTOCO",token:"1348",lot:150},{sym:"HINDALCO",token:"1363",lot:700},{sym:"HINDPETRO",token:"1406",lot:2025},{sym:"HINDUNILVR",token:"1394",lot:300},{sym:"HINDZINC",token:"1424",lot:1225},{sym:"HYUNDAI",token:"25844",lot:275},{sym:"ICICIBANK",token:"4963",lot:700},{sym:"ICICIGI",token:"21770",lot:325},{sym:"ICICIPRULI",token:"18652",lot:925},{sym:"IDEA",token:"14366",lot:71475},{sym:"IDFCFIRSTB",token:"11184",lot:9275},{sym:"IEX",token:"220",lot:3750},{sym:"INDHOTEL",token:"1512",lot:1000},{sym:"INDIANB",token:"14309",lot:1000},{sym:"INDIGO",token:"11195",lot:150},{sym:"INDUSINDBK",token:"5258",lot:700},{sym:"INDUSTOWER",token:"29135",lot:1700},{sym:"INFY",token:"1594",lot:400},{sym:"INOXWIND",token:"7852",lot:3575},{sym:"IOC",token:"1624",lot:4875},{sym:"IREDA",token:"20261",lot:3450},{sym:"IRFC",token:"2029",lot:4250},{sym:"ITC",token:"1660",lot:1600},{sym:"JINDALSTEL",token:"6733",lot:625},{sym:"JIOFIN",token:"18143",lot:2350},{sym:"JSWENERGY",token:"17869",lot:1000},{sym:"JSWSTEEL",token:"11723",lot:675},{sym:"JUBLFOOD",token:"18096",lot:1250},{sym:"KALYANKJIL",token:"2955",lot:1175},{sym:"KAYNES",token:"12092",lot:100},{sym:"KEI",token:"13310",lot:175},{sym:"KFINTECH",token:"13359",lot:500},{sym:"KOTAKBANK",token:"1922",lot:2000},{sym:"KPITTECH",token:"9683",lot:425},{sym:"LAURUSLABS",token:"19234",lot:850},{sym:"LICHSGFIN",token:"1997",lot:1000},{sym:"LICI",token:"9480",lot:1400},{sym:"LODHA",token:"3220",lot:450},{sym:"LT",token:"11483",lot:175},{sym:"LTF",token:"24948",lot:2250},{sym:"LTM",token:"17818",lot:150},{sym:"LUPIN",token:"10440",lot:425},{sym:"M&M",token:"2031",lot:200},{sym:"MANAPPURAM",token:"19061",lot:3000},{sym:"MANKIND",token:"15380",lot:225},{sym:"MARICO",token:"4067",lot:1200},{sym:"MARUTI",token:"10999",lot:50},{sym:"MAXHEALTH",token:"22377",lot:525},{sym:"MAZDOCK",token:"509",lot:200},{sym:"MCX",token:"31181",lot:625},{sym:"MFSL",token:"2142",lot:400},{sym:"MOTHERSON",token:"25510",lot:6150},{sym:"MOTILALOFS",token:"14947",lot:775},{sym:"MPHASIS",token:"4503",lot:275},{sym:"MUTHOOTFIN",token:"23650",lot:275},{sym:"NAM-INDIA",token:"357",lot:625},{sym:"NATIONALUM",token:"6364",lot:1875},{sym:"NAUKRI",token:"13751",lot:375},{sym:"NBCC",token:"31415",lot:6500},{sym:"NESTLEIND",token:"17963",lot:500},{sym:"NHPC",token:"17400",lot:6400},{sym:"NMDC",token:"15332",lot:6750},{sym:"NTPC",token:"11630",lot:1500},{sym:"NYKAA",token:"6545",lot:3125},{sym:"OBEROIRLTY",token:"20242",lot:350},{sym:"OFSS",token:"10738",lot:75},{sym:"OIL",token:"17438",lot:1400},{sym:"ONGC",token:"2475",lot:2250},{sym:"PAGEIND",token:"14413",lot:15},{sym:"PATANJALI",token:"17029",lot:900},{sym:"PAYTM",token:"6705",lot:725},{sym:"PFC",token:"14299",lot:1300},{sym:"PERSISTENT",token:"18365",lot:100},{sym:"PETRONET",token:"11351",lot:1900},{sym:"PGEL",token:"25358",lot:950},{sym:"PHOENIXLTD",token:"14552",lot:350},{sym:"PIDILITIND",token:"2664",lot:500},{sym:"PIIND",token:"24184",lot:175},{sym:"PNB",token:"10666",lot:8000},{sym:"PNBHOUSING",token:"18908",lot:650},{sym:"POLICYBZR",token:"6656",lot:350},{sym:"POLYCAB",token:"9590",lot:125},{sym:"POWERGRID",token:"14977",lot:1900},{sym:"PREMIERENE",token:"25049",lot:575},{sym:"PRESTIGE",token:"20302",lot:450},{sym:"RADICO",token:"10990",lot:150},{sym:"RBLBANK",token:"18391",lot:3175},{sym:"RECLTD",token:"15355",lot:1400},{sym:"RELIANCE",token:"2885",lot:500},{sym:"RVNL",token:"9552",lot:1525},{sym:"SAIL",token:"2963",lot:4700},{sym:"SBICARD",token:"17971",lot:800},{sym:"SBILIFE",token:"21808",lot:375},{sym:"SBIN",token:"3045",lot:750},{sym:"SHREECEM",token:"3103",lot:25},{sym:"SHRIRAMFIN",token:"4306",lot:825},{sym:"SIEMENS",token:"3150",lot:175},{sym:"SOLARINDS",token:"13332",lot:50},{sym:"SONACOMS",token:"4684",lot:1225},{sym:"SRF",token:"3273",lot:200},{sym:"SUNPHARMA",token:"3351",lot:350},{sym:"SUPREMEIND",token:"3363",lot:175},{sym:"SUZLON",token:"12018",lot:9025},{sym:"SWIGGY",token:"27066",lot:1300},{sym:"TATACONSUM",token:"3432",lot:550},{sym:"TATAELXSI",token:"3411",lot:100},{sym:"TATAPOWER",token:"3426",lot:1450},{sym:"TATASTEEL",token:"3499",lot:2750},{sym:"TCS",token:"11536",lot:175},{sym:"TECHM",token:"13538",lot:600},{sym:"TIINDIA",token:"312",lot:200},{sym:"TITAN",token:"3506",lot:175},{sym:"TORNTPHARM",token:"3518",lot:125},{sym:"TRENT",token:"1964",lot:150},{sym:"TVSMOTOR",token:"8479",lot:175},{sym:"ULTRACEMCO",token:"11532",lot:50},{sym:"UNIONBANK",token:"10753",lot:4425},{sym:"UNITDSPR",token:"10447",lot:400},{sym:"UNOMINDA",token:"14154",lot:550},{sym:"UPL",token:"11287",lot:1355},{sym:"VBL",token:"18921",lot:1125},{sym:"VEDL",token:"3063",lot:1150},{sym:"VOLTAS",token:"3718",lot:375},{sym:"WIPRO",token:"3787",lot:3000},{sym:"YESBANK",token:"11915",lot:31100},{sym:"ZYDUSLIFE",token:"7929",lot:900}];
const AUTOSCAN_IDX = [{sym:"NIFTY",token:"99926000",lot:65,isIndex:!0},{sym:"BANKNIFTY",token:"99926009",lot:30,isIndex:!0},{sym:"FINNIFTY",token:"99926037",lot:60,isIndex:!0},{sym:"MIDCPNIFTY",token:"99926074",lot:120,isIndex:!0}];
let SERVER_SIGNALS = [];
let serverScanRunning = false;
let serverScanCount = 0;
let SERVER_MAX_CAPITAL = 30000; // capital cap per lot (rough pre-filter, adjustable)

// Dynamic stock list cache — refreshed from /fno-stock-list (Angel One scrip master),
// falls back to the static list above if the derive fails or hasn't run yet.
let AUTOSCAN_STOCKS_DYNAMIC = null;
let autoscanListFetchTime = 0;
const AUTOSCAN_LIST_TTL = 14400000; // 4 hours, matches instrument master cache elsewhere

async function getAutoscanStockList() {
  if (AUTOSCAN_STOCKS_DYNAMIC && (Date.now() - autoscanListFetchTime) < AUTOSCAN_LIST_TTL) {
    return AUTOSCAN_STOCKS_DYNAMIC;
  }
  try {
    const r = await axios.get(`http://localhost:${PORT}/fno-stock-list`, {timeout:30000});
    if (r.data && r.data.status && r.data.stocks && r.data.stocks.length) {
      const valid = r.data.stocks.filter(s => s.token && s.lot);
      if (valid.length) {
        AUTOSCAN_STOCKS_DYNAMIC = valid;
        autoscanListFetchTime = Date.now();
        log(`[AUTOSCAN] Stock list refreshed from scrip master: ${valid.length} stocks`, "OK");
        return AUTOSCAN_STOCKS_DYNAMIC;
      }
    }
  } catch(e) {
    log(`[AUTOSCAN] Stock list auto-derive failed, using fallback: ${e.message}`, "WARN");
  }
  return AUTOSCAN_STOCKS_FALLBACK;
}

// Rough pre-filter using lot size alone (premium isn't known until after the API call).
// Assumes a conservative minimum realistic premium of ₹5 to estimate worst-case cost;
// symbols whose lot size alone would blow the cap even at ₹5 premium are skipped upfront.
function isLotTooExpensive(stk) {
  if (!stk.lot) return false;
  const roughMinCost = 5 * stk.lot * 1.2;
  return roughMinCost > SERVER_MAX_CAPITAL;
}

// ── F&O BAN LIST (2026-12-17) ────────────────────────────────────────────────
// NSE's own daily ban-list file (authoritative; quantsapp etc. just mirror this).
// Published once per trading day before market open and fixed all session —
// so this fetches once at startup, then once per calendar day (IST), not on
// a rolling timer. Re-checked every scan cycle but only refetches on date change.
let BAN_LIST = new Set();
let banListFetchDateIST = null; // "YYYY-MM-DD" in IST of the last successful fetch
const BAN_LIST_URL = "https://nsearchives.nseindia.com/content/fo/fo_secban.csv";

function todayISTDateStr() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" }); // YYYY-MM-DD
}

async function getBanList() {
  const todayIST = todayISTDateStr();
  if (BAN_LIST.size && banListFetchDateIST === todayIST) return BAN_LIST;
  try {
    const r = await axios.get(BAN_LIST_URL, {
      timeout: 15000,
      headers: { "User-Agent": "Mozilla/5.0" } // NSE blocks requests with no UA
    });
    // File format: one header line, then "SR,SYMBOL" rows (symbol in col 2, no header names).
    const rows = String(r.data).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const syms = rows.slice(1) // skip header
      .map(l => l.split(",")[1]?.trim().toUpperCase())
      .filter(Boolean);
    if (syms.length) {
      BAN_LIST = new Set(syms);
      banListFetchDateIST = todayIST;
      log(`[BANLIST] Refreshed for ${todayIST}: ${syms.length} symbols in ban (${syms.slice(0,5).join(", ")}${syms.length>5?"…":""})`, "OK");
    } else {
      log(`[BANLIST] Fetch returned no symbols — keeping previous list (${BAN_LIST.size})`, "WARN");
    }
  } catch(e) {
    log(`[BANLIST] Fetch failed, keeping previous list (${BAN_LIST.size}): ${e.message}`, "WARN");
  }
  return BAN_LIST;
}

app.get("/ban-list-status", (req, res) => {
  res.json({
    status: true,
    count: BAN_LIST.size,
    symbols: [...BAN_LIST],
    lastFetchDateIST: banListFetchDateIST
  });
});

async function runServerScan() {
  if (!isAuthenticated()) return;
  if (serverScanRunning) return;
  const ms = marketStatus();
  if (!ms.open) return;
  serverScanRunning = true;
  try {
    const stockList = await getAutoscanStockList();
    const banList = await getBanList();
    const allSyms = [...AUTOSCAN_IDX, ...stockList]
      .filter(s => s.isIndex || !isLotTooExpensive(s))
      .filter(s => s.isIndex || !banList.has(s.sym.toUpperCase()));
    // sort by last known score (hot stocks first), with jitter for variety
    const lastScore = {};
    SERVER_SIGNALS.forEach(s => { if (!lastScore[s.sym] || s.score > lastScore[s.sym]) lastScore[s.sym] = s.score; });
    allSyms.sort((a, b) => {
      const sa = (lastScore[a.sym] || 0) + Math.random() * 10;
      const sb = (lastScore[b.sym] || 0) + Math.random() * 10;
      return sb - sa;
    });
    const batch = allSyms.slice(serverScanCount % allSyms.length, (serverScanCount % allSyms.length) + 20);
    serverScanCount += 20;
    const results = [];
    for (const stk of batch) {
      try {
        const q = await axios.post(`http://localhost:${PORT}/quote`, {mode:"FULL",exchangeTokens:{NSE:[String(stk.token)]}}, {headers:{"Content-Type":"application/json"}});
        const qData=q.data?.data?.fetched?.[0];
        const spot = parseFloat(qData?.ltp || 0);
        if (!spot) continue;
        // Pseudo-CVD accumulation: totBuyQuan - totSellQuan from FULL depth snapshot
        const buyQ=parseInt(qData?.totBuyQuan||0),sellQ=parseInt(qData?.totSellQuan||0);
        if(buyQ||sellQ){
          const tok=String(stk.token);
          const now=Date.now();
          const todayStr=new Date().toISOString().slice(0,10);
          if(!CVD_CACHE[tok]||CVD_CACHE[tok].date!==todayStr){
            CVD_CACHE[tok]={cumulative:0,cycleCount:0,date:todayStr,lastTs:now};
          }
          CVD_CACHE[tok].cumulative+=buyQ-sellQ;
          CVD_CACHE[tok].cycleCount++;
          CVD_CACHE[tok].lastTs=now;
        }
        for (const typ of ["CE","PE"]) {
          const sig = await axios.post(`http://localhost:${PORT}/signal-analysis`, {symbolToken:String(stk.token),sym:stk.sym,exchange:"NSE",isIndex:!!stk.isIndex,spotPrice:spot,type:typ}, {headers:{"Content-Type":"application/json"}});
          const g = sig.data;
          // REMOVED (2026-09-28): all Telegram alerting (tryAlertScan, the dual-generator
          // worthChecking pre-filter, and later the /telegram-alert endpoint) has been
          // removed per explicit user decision. This loop now only feeds
          // SERVER_SIGNALS/auto-scan-status, nothing pushes to Telegram anymore.
          if (g && g.status && g.score >= MIN_CONFIDENCE && g.verdict !== "AVOID" && g.verdict !== "TRAP" && g.verdict !== "BLOCKED") {
            results.push({sym:stk.sym,type:typ,score:g.score,verdict:g.verdict,spotPrice:spot,ts:Date.now()});
            tgAlert(stk.sym, typ, g.score, g.verdict, spot, {...g, lot: stk.lot});
          }
        }
      } catch(e) { /* skip symbol on error, continue loop */ }
    }
    if (results.length) {
      SERVER_SIGNALS = [...results, ...SERVER_SIGNALS].slice(0, 100);
      log(`[AUTOSCAN] ${results.length} signals found (server-side, background-safe)`, "OK");
    }
  } catch(e) {
    log(`[AUTOSCAN] error: ${e.message}`, "WARN");
  } finally {
    serverScanRunning = false;
  }
}

setInterval(runServerScan, 20000);

app.get("/auto-scan-status", (req, res) => {
  res.json({status:true, authenticated:isAuthenticated(), signals:SERVER_SIGNALS, count:SERVER_SIGNALS.length});
});

loadSignalLogFromDisk();
app.listen(PORT,()=>{
  console.log("\n╔══════════════════════════════════════════════════════════════╗");
  console.log("║   NSE F&O Signal Engine — DILIP FXO v5.1                     ║");
  console.log("╠══════════════════════════════════════════════════════════════╣");
  console.log(`║   Server  : http://localhost:${PORT}                                  ║`);
  console.log("║   v3.1: /market-status /oi-history /signal-log               ║");
  console.log("║   v3.2: OI momentum in scoring · expiryRisk weight           ║");
  console.log("║   v3.4: VIX→GammaBlast, NSE cookie refresh, log persist      ║");
  console.log("║   v5.0: Volume scoring · notifications · zero-premium skip   ║");
  console.log("║   v5.1: PCR delta scoring · OI velocity bonus · banner sync  ║");
  console.log("╚══════════════════════════════════════════════════════════════╝\n");
  log("Listening for connections...","OK");
});
