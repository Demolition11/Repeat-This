import { useEffect, useRef, useState, useCallback } from "react";
import { AreaChart, Area, XAxis, YAxis, ResponsiveContainer, Tooltip } from "recharts";

const LOG_TYPES = ["SAFE", "WARN", "DANGER", "INTEL", "SCAN", "TUMOR"];

type LogEntry = {
  time: string;
  type: string;
  message: string;
};

const INITIAL_LOGS: LogEntry[] = [
  { time: "02:11", type: "SAFE", message: "SSH daemon" },
  { time: "02:11", type: "WARN", message: "fetch — unknown CDN" },
  { time: "02:11", type: "SAFE", message: "poly:data CLEAN" },
  { time: "02:11", type: "WARN", message: "webpack override" },
  { time: "02:11", type: "SAFE", message: "agents — deps OK" },
  { time: "02:12", type: "DANGER", message: "~/.ssh/id_rsa TARGET" },
  { time: "02:12", type: "SAFE", message: "insider-tracker CLEAN" },
  { time: "02:12", type: "WARN", message: "blob /bin/native.so" },
  { time: "02:12", type: "DANGER", message: "eval() in dep" },
  { time: "02:12", type: "WARN", message: "obfuscated utils.js" },
  { time: "02:12", type: "SAFE", message: "poly-maker OK" },
  { time: "02:12", type: "WARN", message: "fetch — unknown CDN" },
  { time: "02:12", type: "SAFE", message: "poly_data CLEAN" },
  { time: "02:12", type: "INTEL", message: "0x7a1...f2s flagged" },
  { time: "02:13", type: "WARN", message: "agents advisory out" },
  { time: "02:13", type: "WARN", message: "fetch — unknown CDN" },
  { time: "02:13", type: "SAFE", message: "poly-maker VERIFIED" },
  { time: "02:13", type: "WARN", message: "unknown pm-helper@0.1.2" },
  { time: "02:13", type: "DANGER", message: "npm hook + cred dump" },
  { time: "02:13", type: "INTEL", message: "IoC matches" },
  { time: "02:13", type: "SCAN", message: "git log — 231 commits" },
  { time: "02:13", type: "DANGER", message: "npm hook + cred dump" },
  { time: "02:13", type: "INTEL", message: "IoC matched" },
  { time: "02:14", type: "WARN", message: "fetch — unknown CDN" },
  { time: "02:14", type: "SAFE", message: "agents — deps OK" },
  { time: "02:14", type: "SCAN", message: "binary entropy check" },
  { time: "02:14", type: "SCAN", message: "tree-shake audit" },
  { time: "02:14", type: "WARN", message: "typosquat detected" },
  { time: "02:14", type: "WARN", message: "typosquat detected" },
  { time: "02:14", type: "DANGER", message: "KEY EXFIL — 45.33.xx" },
  { time: "02:14", type: "WARN", message: "fetch — unknown CDN" },
  { time: "02:14", type: "DANGER", message: "eval() in dep" },
  { time: "02:14", type: "INTEL", message: "3 linked campaigns" },
  { time: "02:14", type: "DANGER", message: "npm hook + cred dump" },
  { time: "02:14", type: "SAFE", message: "poly-maker OK" },
  { time: "02:15", type: "INTEL", message: "takedown pending" },
  { time: "02:15", type: "DANGER", message: "POLYGON_KEY STEAL" },
  { time: "02:15", type: "WARN", message: "webpack override" },
  { time: "02:15", type: "SAFE", message: "polybot SAFE" },
  { time: "02:15", type: "DANGER", message: "C2 beacon detected" },
  { time: "02:15", type: "SCAN", message: "star velocity check" },
  { time: "02:15", type: "DANGER", message: "eval() in dep" },
  { time: "02:15", type: "INTEL", message: "signature cross-ref" },
  { time: "02:15", type: "INTEL", message: "0x7a1...f2s flagged" },
  { time: "02:15", type: "SCAN", message: "manifest check" },
  { time: "02:15", type: "WARN", message: "typosquat detected" },
  { time: "02:15", type: "SCAN", message: "hash verify" },
  { time: "02:15", type: "SCAN", message: "npm audit running" },
  { time: "02:15", type: "WARN", message: "b64 payload config" },
  { time: "02:15", type: "WARN", message: "webpack override" },
  { time: "02:16", type: "INTEL", message: "C2: Moldova" },
  { time: "02:16", type: "SCAN", message: "pattern prep" },
];

const REPO_DATA = [
  { name: "warproxxx/poly_data", stars: 846, forks: 152, age: "14hr", trust: "A", score: 96 },
  { name: "Polymarket/poly-clob-client", stars: 947, forks: 108, age: "2yr", trust: "A", score: 94 },
  { name: "NYTE/polyterra", stars: 32, forks: 8, age: "3mo", trust: "A", score: 92 },
  { name: "pselamy/insider-tracker", stars: 63, forks: 11, age: "10mo", trust: "B", score: 88 },
  { name: "Polymarket/agents", stars: 2640, forks: 615, age: "10mo", trust: "B", score: 83 },
  { name: "warproxxx/poly-maker", stars: 963, forks: 381, age: "13mo", trust: "A", score: 80 },
  { name: "ent0n29/polybot", stars: 316, forks: 74, age: "11mo", trust: "B", score: 74 },
  { name: "xx/poly-copy-bot", stars: 534, forks: 89, age: "3yr", trust: "C", score: 40 },
  { name: "pm-arb-engine-v2", stars: 1200, forks: 312, age: "6d", trust: "-", score: 20 },
  { name: "defi-predict-toolkit", stars: 847, forks: 301, age: "10d", trust: "F", score: 8 },
  { name: "poly-sniper-pro", stars: 475, forks: 145, age: "4d", trust: "-", score: 5 },
];

const THREATS = [
  { name: "excluder-mcp-package@1.0.4", severity: "CRITICAL", desc: ".env exfil via postinstall → 45.33.xx.xx:8443" },
  { name: "polymarket-copy-trading-bot", severity: "HIGH", desc: "credential harvest masked as bot, 127 installs" },
  { name: "pm-arb-engine-v2", severity: "HIGH", desc: "+1.25bw in sdb. /lib/native.sa binary" },
  { name: "polymarket-sniper-pro", severity: "MED", desc: "fetch() → externalco.io/collect" },
  { name: "defi-prediction-toolkit", severity: "CRITICAL", desc: "eval(stub()) = POLYGON_PRIVATE_KEY" },
  { name: "clob-trader-utils@0.9.1", severity: "HIGH", desc: "postinstall ~/.ssh/id_rsa + .env + .aws" },
  { name: "fast-poly-executor", severity: "MED", desc: "os://94.131.xx.xx:9944 keystroke stream" },
];

const MARKET_INDICATORS = [
  { name: "BTC_5M", buy: 85, sell: 15 },
  { name: "TRUMP_DH", buy: 72, sell: 28 },
  { name: "ETH_5M", buy: 60, sell: 40 },
  { name: "FED_CUT", buy: 45, sell: 55 },
  { name: "OIL_65", buy: 35, sell: 65 },
  { name: "GOLD_2400", buy: 25, sell: 75 },
  { name: "SPX_5M", buy: 55, sell: 45 },
];

const ATTACK_IPS = [
  "→ 45.33.xx.xx:8443",
  "→ 45.33.xx.xx:8443",
  "→ 91.215.xx.xx:5000",
  "→ 45.33.xx.xx:8443",
  "→ 104.248.xx.xx:5000",
];

function generateChartData() {
  const data = [];
  let value = 100;
  for (let i = 0; i < 80; i++) {
    const noise = (Math.random() - 0.48) * 8;
    value = Math.max(50, value + noise);
    if (i > 55) value += (i - 55) * 1.2;
    data.push({ t: i, v: Math.round(value * 100) / 100 });
  }
  return data;
}

const CHART_DATA = generateChartData();

function getLogColor(type: string) {
  switch (type) {
    case "SAFE": return "text-green-400";
    case "WARN": return "text-yellow-400";
    case "DANGER": return "text-red-500";
    case "INTEL": return "text-blue-400";
    case "SCAN": return "text-cyan-400";
    case "TUMOR": return "text-red-600";
    default: return "text-green-400";
  }
}

function getSeverityColor(severity: string) {
  switch (severity) {
    case "CRITICAL": return "text-red-500";
    case "HIGH": return "text-orange-400";
    case "MED": return "text-yellow-400";
    default: return "text-gray-400";
  }
}

function getTrustColor(trust: string) {
  switch (trust) {
    case "A": return "text-green-400";
    case "B": return "text-yellow-400";
    case "C": return "text-orange-400";
    case "F": return "text-red-500";
    default: return "text-gray-500";
  }
}

function LogFeed() {
  const [logs, setLogs] = useState<LogEntry[]>(INITIAL_LOGS);
  const containerRef = useRef<HTMLDivElement>(null);

  const addLog = useCallback(() => {
    const types = ["SAFE", "WARN", "DANGER", "INTEL", "SCAN"];
    const messages = [
      "poly-maker OK", "fetch — unknown CDN", "npm hook + cred dump",
      "binary entropy check", "IoC matches", "typosquat detected",
      "eval() in dep", "hash verify", "agents — deps OK",
      "POLYGON_KEY STEAL", "C2 beacon detected", "manifest check",
    ];
    const newLog: LogEntry = {
      time: `0${Math.floor(Math.random() * 3) + 2}:${Math.floor(Math.random() * 60).toString().padStart(2, "0")}`,
      type: types[Math.floor(Math.random() * types.length)],
      message: messages[Math.floor(Math.random() * messages.length)],
    };
    setLogs(prev => [...prev.slice(-80), newLog]);
  }, []);

  useEffect(() => {
    const interval = setInterval(addLog, 400);
    return () => clearInterval(interval);
  }, [addLog]);

  useEffect(() => {
    if (containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }
  }, [logs]);

  return (
    <div ref={containerRef} className="overflow-y-auto h-full" style={{ scrollbarWidth: "none" }}>
      {logs.map((log, i) => (
        <div key={i} className="flex gap-1 leading-4 py-px">
          <span className="text-gray-600 shrink-0">{log.time}</span>
          <span className={`shrink-0 font-bold w-14 ${getLogColor(log.type)}`}>+{log.type}</span>
          <span className="text-green-300 truncate">{log.message}</span>
        </div>
      ))}
    </div>
  );
}

function ProgressBar({ value, color = "bg-green-500" }: { value: number; color?: string }) {
  return (
    <div className="w-full bg-gray-900 h-2 rounded-none">
      <div className={`h-2 ${color} transition-all`} style={{ width: `${value}%` }} />
    </div>
  );
}

export default function Dashboard() {
  const [time, setTime] = useState(new Date());
  const [pnl, setPnl] = useState(793.39);
  const [inventory, setInventory] = useState(5);

  useEffect(() => {
    const interval = setInterval(() => {
      setTime(new Date());
      setPnl(prev => prev + (Math.random() - 0.45) * 2);
    }, 1000);
    return () => clearInterval(interval);
  }, []);

  const uptime = `00:${String(Math.floor((time.getSeconds() / 60) * 60 + time.getSeconds()) % 60).padStart(2, "0")}:${String(time.getSeconds()).padStart(2, "0")}`;

  return (
    <div className="w-screen h-screen bg-black text-green-400 font-mono text-xs overflow-hidden flex flex-col">
      {/* Top Header */}
      <div className="border-b border-green-900 px-2 py-1 flex items-center justify-between bg-black shrink-0">
        <div className="flex items-center gap-4">
          <span className="text-green-400 font-bold tracking-widest text-sm">REPO SENTINEL</span>
        </div>
        <div className="flex items-center gap-4 text-green-600 text-xs">
          <span>SYS <span className="text-green-400">v3.1.7</span></span>
          <span>PID <span className="text-green-400">44821</span></span>
          <span>MODE <span className="text-yellow-400 font-bold">DEEP</span></span>
          <span>REPOS <span className="text-green-400">664</span></span>
          <span>NET <span className="text-green-400">SYNC</span></span>
        </div>
        <div className="text-red-500 font-bold blink text-xs tracking-widest">● SCANNING</div>
      </div>

      {/* Sub-header stats */}
      <div className="border-b border-green-900 px-2 py-px flex items-center gap-6 bg-black shrink-0 text-xs">
        <span className="text-green-600">SCANNED <span className="text-green-400">227</span></span>
        <span className="text-red-600">MALICIOUS <span className="text-red-500">38</span></span>
        <span className="text-yellow-600">SUSPECT <span className="text-yellow-400">58</span></span>
        <span className="text-green-600">CLEAN <span className="text-green-400">82</span></span>
        <span className="text-green-600">DEPS <span className="text-green-400">2 289</span></span>
        <span className="text-red-600">KEYS <span className="text-red-500">36</span></span>
        <span className="text-green-600">LATENCY <span className="text-green-400">2ms</span></span>
        <span className="text-green-600">UPTIME <span className="text-green-400">{uptime}</span></span>
      </div>

      {/* Main Content */}
      <div className="flex flex-1 overflow-hidden">
        {/* Left Column - Log Feed */}
        <div className="w-52 border-r border-green-900 flex flex-col overflow-hidden shrink-0">
          <div className="text-green-600 px-1 py-px border-b border-green-900 shrink-0">
            ● EVENT STREAM
          </div>
          <div className="flex-1 overflow-hidden px-1">
            <LogFeed />
          </div>
        </div>

        {/* Center Column */}
        <div className="flex-1 flex flex-col overflow-hidden">
          {/* Stats Row */}
          <div className="border-b border-green-900 px-2 py-1 flex items-center gap-8 shrink-0">
            <div className="text-center">
              <div className="text-red-500 font-bold text-xl">668</div>
              <div className="text-red-600 text-xs">MALICIOUS</div>
            </div>
            <div className="text-center">
              <div className="text-yellow-400 font-bold text-xl">14,285</div>
              <div className="text-yellow-600 text-xs">VICTIMS</div>
            </div>
            <div className="text-center">
              <div className="text-red-500 font-bold text-xl">$1.7M</div>
              <div className="text-red-600 text-xs">STOLEN</div>
            </div>
            <div className="text-center">
              <div className="text-green-400 font-bold text-xl">7</div>
              <div className="text-green-600 text-xs">DAYS</div>
            </div>
            <div className="text-center">
              <div className="text-green-400 font-bold text-xl">92.4%</div>
              <div className="text-green-600 text-xs">LOSS</div>
            </div>
          </div>

          {/* Repo Table */}
          <div className="border-b border-green-900 shrink-0">
            <div className="px-2 py-px text-green-600 text-xs">● REPOSITORY SCAN</div>
            <table className="w-full text-xs">
              <thead>
                <tr className="text-green-600 border-b border-green-900">
                  <th className="text-left px-2 py-px">REPOSITORY</th>
                  <th className="text-right px-1">STARS</th>
                  <th className="text-right px-1">FORKS</th>
                  <th className="text-right px-1">AGE</th>
                  <th className="text-right px-1">IDS</th>
                  <th className="text-right px-1">TRUST</th>
                </tr>
              </thead>
              <tbody>
                {REPO_DATA.map((repo, i) => (
                  <tr key={i} className="border-b border-green-950 hover:bg-green-950">
                    <td className="px-2 py-px text-green-300 flex items-center gap-1">
                      <span className="text-green-600">●</span>
                      <span className="truncate max-w-40">{repo.name}</span>
                    </td>
                    <td className="text-right px-1 text-green-400">+{(repo.stars / 1000).toFixed(repo.stars > 999 ? 1 : 0)}{repo.stars > 999 ? "k" : ""}</td>
                    <td className="text-right px-1 text-green-400">{repo.forks}</td>
                    <td className="text-right px-1 text-green-600">{repo.age}</td>
                    <td className="text-right px-1">
                      <div className="w-16 ml-auto">
                        <ProgressBar value={repo.score} color={repo.score > 70 ? "bg-green-500" : repo.score > 30 ? "bg-yellow-500" : "bg-red-500"} />
                      </div>
                    </td>
                    <td className={`text-right px-2 font-bold ${getTrustColor(repo.trust)}`}>{repo.trust}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Chart Area */}
          <div className="flex-1 flex overflow-hidden">
            <div className="flex-1 flex flex-col overflow-hidden">
              <div className="px-2 py-px text-green-600 text-xs border-b border-green-900 shrink-0">
                ● SESSION P&L — SPREAD CAPTURE
              </div>
              <div className="flex-1 relative">
                <div className="absolute inset-0 flex items-center justify-center">
                  <span className="text-green-400 font-bold text-2xl z-10">
                    +${pnl.toFixed(2)}
                  </span>
                </div>
                <ResponsiveContainer width="100%" height="100%">
                  <AreaChart data={CHART_DATA} margin={{ top: 5, right: 5, bottom: 0, left: 0 }}>
                    <defs>
                      <linearGradient id="pnl" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="5%" stopColor="#22c55e" stopOpacity={0.3} />
                        <stop offset="95%" stopColor="#22c55e" stopOpacity={0} />
                      </linearGradient>
                    </defs>
                    <XAxis dataKey="t" hide />
                    <YAxis hide domain={["auto", "auto"]} />
                    <Area type="monotone" dataKey="v" stroke="#22c55e" fill="url(#pnl)" strokeWidth={1.5} dot={false} />
                  </AreaChart>
                </ResponsiveContainer>
              </div>
              {/* Attribution */}
              <div className="text-center text-green-900 py-px text-xs border-t border-green-950 shrink-0">OHMO.AI</div>
            </div>

            {/* Right Stats */}
            <div className="w-28 border-l border-green-900 flex flex-col shrink-0 p-1 gap-2">
              <div className="text-center border-b border-green-900 pb-1">
                <div className="text-green-600 text-xs">WIN RATE</div>
                <div className="text-green-400 font-bold text-lg">96.4%</div>
              </div>
              <div className="text-center border-b border-green-900 pb-1">
                <div className="text-green-600 text-xs">SHARPE</div>
                <div className="text-green-400 font-bold text-lg">2.21</div>
              </div>
              <div className="text-center border-b border-green-900 pb-1">
                <div className="text-green-600 text-xs">SPREAD</div>
                <div className="text-green-400 font-bold text-base">$0.025</div>
              </div>
              <div className="text-center border-b border-green-900 pb-1">
                <div className="text-green-600 text-xs">FILLS/S</div>
                <div className="text-green-400 font-bold text-lg">15.1</div>
              </div>
              <div className="text-center">
                <div className="text-green-600 text-xs">INVENTORY</div>
                <div className="text-green-400 font-bold text-lg">+{inventory}</div>
              </div>
            </div>
          </div>

          {/* Strategy Engine */}
          <div className="border-t border-green-900 px-2 py-1 shrink-0 text-xs">
            <div className="text-green-600 mb-1">● STRATEGY ENGINE</div>
            <div className="flex gap-4 flex-wrap">
              <span className="text-green-600">post_bid P = <span className="text-green-400">0.47</span></span>
              <span className="text-green-600">post_ask P = <span className="text-green-400">0.54</span></span>
              <span className="text-green-600">spread = <span className="text-green-400">0.027</span></span>
              <span className="text-green-600">VPIN = <span className="text-green-400">0.23</span></span>
              <span className="text-green-600">inventory = <span className="text-green-400">+3</span></span>
            </div>
            <div className="flex gap-4 mt-1 flex-wrap">
              <span className="text-green-600">profit = <span className="text-green-400">1(spread × qty)</span></span>
              <span className="text-green-600">kill_switch = <span className="text-yellow-400">STANDBY</span></span>
              <span className="text-green-600">VPIN &gt; 0.8 = <span className="text-red-500">HALT</span></span>
            </div>
          </div>

          {/* Dependency Audit */}
          <div className="border-t border-green-900 px-2 py-1 shrink-0 text-xs">
            <div className="text-green-600 mb-1">● DEPENDENCY AUDIT</div>
            <div className="flex gap-4 flex-wrap">
              <span className="text-green-600">solars <span className="text-green-400">0.12.1 ✓ clean</span></span>
              <span className="text-green-600">py-clob-client <span className="text-green-400">0.1+ ✓ clean</span></span>
              <span className="text-green-600">pvicorn <span className="text-green-400">0.20.1 ✓ clean</span></span>
              <span className="text-green-600">fastapi <span className="text-green-400">0.100.3 ✓ clean</span></span>
            </div>
          </div>
        </div>

        {/* Right Column */}
        <div className="w-52 border-l border-green-900 flex flex-col overflow-hidden shrink-0">
          {/* Threat Intelligence */}
          <div className="border-b border-green-900 shrink-0">
            <div className="px-2 py-px text-red-600 text-xs">● THREAT INTELLIGENCE</div>
            <div className="overflow-y-auto max-h-48" style={{ scrollbarWidth: "none" }}>
              {THREATS.map((threat, i) => (
                <div key={i} className="px-2 py-1 border-b border-green-950">
                  <div className={`font-bold text-xs ${getSeverityColor(threat.severity)}`}>{threat.name}</div>
                  <div className="text-green-600 text-xs leading-3 mt-px">{threat.desc}</div>
                  <div className={`text-xs mt-px ${getSeverityColor(threat.severity)}`}>{threat.severity}</div>
                </div>
              ))}
            </div>
          </div>

          {/* Buy/Sell Pressure */}
          <div className="border-b border-green-900 shrink-0">
            <div className="px-2 py-px text-green-600 text-xs">● BUY — PRESSURE — SELL</div>
            <div className="px-2 py-1 space-y-1">
              {MARKET_INDICATORS.map((m, i) => (
                <div key={i}>
                  <div className="text-green-600 text-xs mb-px">{m.name}</div>
                  <div className="flex h-2">
                    <div className="bg-green-500 h-full" style={{ width: `${m.buy}%` }} />
                    <div className="bg-red-500 h-full flex-1" />
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Attack Networks */}
          <div className="flex-1 overflow-hidden">
            <div className="px-2 py-px text-red-600 text-xs border-b border-green-900">● ATTACK NETWORKS</div>
            <div className="px-2 py-1 space-y-px">
              {ATTACK_IPS.map((ip, i) => (
                <div key={i} className={`text-xs ${i % 2 === 0 ? "text-red-500" : i % 3 === 0 ? "text-orange-400" : "text-red-400"}`}>
                  {ip}
                </div>
              ))}
            </div>
            <div className="px-2 py-2 flex items-center justify-center">
              <div className="relative w-12 h-12">
                <div className="absolute inset-0 rounded-full border border-red-700 animate-spin" style={{ animationDuration: "3s" }} />
                <div className="absolute inset-2 rounded-full border border-red-800 animate-spin" style={{ animationDuration: "2s", animationDirection: "reverse" }} />
                <div className="absolute inset-4 rounded-full border border-red-900" />
                <div className="absolute inset-0 flex items-center justify-center">
                  <div className="w-2 h-2 bg-red-500 rounded-full blink" />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
