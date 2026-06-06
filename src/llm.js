// Pluggable "watchdog" aggregator.
//
// The watchdog reads the messages a node has RECEIVED and turns the raw stream
// into a structured situational picture for the human operator. In the real
// product this runs as a *local* LLM on the node so it works with no internet.
//
// Here we support several backends and fall back gracefully so the demo always
// works, even with zero configuration:
//     groq  -> gemini -> ollama -> heuristic (no model, pure code)
//
// Every backend returns: { markdown, backend, model }

import { KINDS } from './messages.js';

const SYSTEM_PROMPT = `You are the on-node "watchdog" of an emergency mesh network used during a total blackout, when normal communications are down.
You are given the short radio messages that THIS node has received from other nodes.
Aggregate them into a concise situational picture for a human operator who must make fast decisions.

Respond in GitHub-flavoured markdown, using ONLY these sections (omit a section if it has no data):
### 🧭 Situation
One or two sentences: the overall picture right now.
### 🛏️ Capacity
Bullet list of facility capacity / bed / staffing status, with numbers when known.
### 🆘 Open requests
Bullet list of unmet resource requests, most urgent first.
### 🤝 Available resources
Bullet list of resources others have offered.
### 🧒 Missing persons
Bullet list, one per person, with the key identifying details.
### ⚠️ Incidents
Bullet list of reported incidents/locations.
### ✅ Suggested priorities
2-4 short, concrete next actions for the operator.

Be terse. Never invent facts that are not in the messages. If two messages are related, group them.`;

function buildUserPrompt(node, messages) {
  if (!messages.length) return 'No messages received yet.';
  const lines = messages.map((m) => {
    const t = new Date(m.ts).toISOString().slice(11, 19);
    const kind = KINDS[m.kind]?.label || m.kind;
    return `- [${t}] (${kind}) from ${m.fromName}: ${m.text}`;
  });
  return `This node is "${node.name}" (${node.role}).\nReceived messages (oldest first):\n${lines.join('\n')}`;
}

// ---------------------------------------------------------------------------
// Backend implementations
// ---------------------------------------------------------------------------

async function callGroq(node, messages, cfg) {
  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.groqKey}`,
    },
    body: JSON.stringify({
      model: cfg.groqModel,
      temperature: 0.2,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildUserPrompt(node, messages) },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Groq ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return { markdown: data.choices[0].message.content.trim(), backend: 'groq', model: cfg.groqModel };
}

async function callGemini(node, messages, cfg) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${cfg.geminiModel}:generateContent?key=${cfg.geminiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: 'user', parts: [{ text: buildUserPrompt(node, messages) }] }],
      generationConfig: { temperature: 0.2 },
    }),
  });
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${await res.text()}`);
  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') || '';
  return { markdown: text.trim(), backend: 'gemini', model: cfg.geminiModel };
}

async function callOllama(node, messages, cfg) {
  const res = await fetch(`${cfg.ollamaUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: cfg.ollamaModel,
      stream: false,
      options: { temperature: 0.2 },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildUserPrompt(node, messages) },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return { markdown: data.message.content.trim(), backend: 'ollama', model: cfg.ollamaModel };
}

// ---------------------------------------------------------------------------
// Heuristic fallback — no model, pure code. Always available, fully offline.
// It is intentionally simple but produces a genuinely useful structured view
// by grouping the messages by kind and pulling out numbers/keywords.
// ---------------------------------------------------------------------------

function heuristic(node, messages) {
  if (!messages.length) {
    return { markdown: '_No messages received yet._', backend: 'heuristic', model: 'rules' };
  }
  const by = (k) => messages.filter((m) => m.kind === k);
  const out = [];

  const incidents = by('INCIDENT');
  const capacity = by('CAPACITY');
  const requests = by('RESOURCE_REQUEST');
  const offers = by('RESOURCE_OFFER');
  const missing = by('MISSING_PERSON');
  const status = by('STATUS');
  const free = by('FREE');

  out.push('### 🧭 Situation');
  out.push(
    `${messages.length} message(s) received. ` +
      `${incidents.length} incident(s), ${requests.length} open request(s), ` +
      `${offers.length} offer(s), ${missing.length} missing person(s).`
  );

  const fmt = (m) => `- ${m.text}  _(from ${m.fromName})_`;

  if (capacity.length || status.length) {
    out.push('\n### 🛏️ Capacity & infrastructure');
    [...capacity, ...status].forEach((m) => out.push(fmt(m)));
  }
  if (requests.length) {
    out.push('\n### 🆘 Open requests');
    // Naive urgency sort: messages mentioning urgency keywords float to the top.
    const urgent = /urgent|asap|now|critical|immediately|bleeding|dying/i;
    [...requests].sort((a, b) => (urgent.test(b.text) ? 1 : 0) - (urgent.test(a.text) ? 1 : 0))
      .forEach((m) => out.push(fmt(m)));
  }
  if (offers.length) {
    out.push('\n### 🤝 Available resources');
    offers.forEach((m) => out.push(fmt(m)));
  }
  if (missing.length) {
    out.push('\n### 🧒 Missing persons');
    missing.forEach((m) => out.push(fmt(m)));
  }
  if (incidents.length) {
    out.push('\n### ⚠️ Incidents');
    incidents.forEach((m) => out.push(fmt(m)));
  }
  if (free.length) {
    out.push('\n### 💬 Other');
    free.forEach((m) => out.push(fmt(m)));
  }

  // Suggested priorities — simple rules.
  const prio = [];
  if (missing.length) prio.push(`Cross-check ${missing.length} missing-person report(s) against arrivals.`);
  if (requests.length && offers.length) prio.push('Match open requests against available resources (see above).');
  else if (requests.length) prio.push('Escalate open requests — no matching offers yet.');
  if (status.some((m) => /fuel|battery|generator|power/i.test(m.text))) prio.push('Watch power/fuel status — infrastructure at risk.');
  if (incidents.length) prio.push('Confirm trauma capacity for active incident sites.');
  if (prio.length) {
    out.push('\n### ✅ Suggested priorities');
    prio.slice(0, 4).forEach((p) => out.push(`- ${p}`));
  }

  return { markdown: out.join('\n'), backend: 'heuristic', model: 'rules' };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

export function makeWatchdog(env = process.env) {
  const cfg = {
    backend: (env.LLM_BACKEND || 'auto').toLowerCase(),
    groqKey: env.GROQ_API_KEY?.trim(),
    groqModel: env.GROQ_MODEL || 'llama-3.1-8b-instant',
    geminiKey: env.GEMINI_API_KEY?.trim(),
    geminiModel: env.GEMINI_MODEL || 'gemini-1.5-flash',
    ollamaUrl: env.OLLAMA_URL || 'http://localhost:11434',
    ollamaModel: env.OLLAMA_MODEL || 'llama3.2',
  };

  // Build the ordered list of backends to try.
  function chain() {
    if (cfg.backend === 'mock') return ['heuristic'];
    if (cfg.backend === 'groq') return ['groq', 'heuristic'];
    if (cfg.backend === 'gemini') return ['gemini', 'heuristic'];
    if (cfg.backend === 'ollama') return ['ollama', 'heuristic'];
    // auto
    const c = [];
    if (cfg.groqKey) c.push('groq');
    if (cfg.geminiKey) c.push('gemini');
    c.push('ollama'); // cheap to try; falls through if not running
    c.push('heuristic');
    return c;
  }

  const impls = {
    groq: callGroq,
    gemini: callGemini,
    ollama: callOllama,
    heuristic: async (n, m) => heuristic(n, m),
  };

  async function aggregate(node, messages) {
    const errors = [];
    for (const name of chain()) {
      try {
        const result = await impls[name](node, messages, cfg);
        if (result.markdown) {
          if (errors.length) result.fallbackFrom = errors;
          return result;
        }
      } catch (err) {
        errors.push(`${name}: ${err.message.slice(0, 120)}`);
      }
    }
    // Should never happen (heuristic never throws), but just in case:
    return { markdown: '_Watchdog unavailable._', backend: 'none', model: '-', fallbackFrom: errors };
  }

  // Describe the active config for the UI/logs.
  const planned = chain();
  return { aggregate, planned };
}
