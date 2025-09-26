const DEFAULT_AI_ENDPOINT = 'http://localhost:11434/api/generate';
const DEFAULT_AI_MODEL = 'llama3';
const AI_REQUEST_TIMEOUT = 10000; // ms

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.action) {
    return false;
  }

  if (message.action === 'aiSimplify') {
    handleAiSimplify(message)
      .then(sendResponse)
      .catch((error) => {
        console.error('Dumbify: AI simplify error', error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  if (message.action === 'aiSummarize') {
    handleAiSummarize(message)
      .then(sendResponse)
      .catch((error) => {
        console.error('Dumbify: AI summary error', error);
        sendResponse({ success: false, error: error.message });
      });
    return true;
  }

  return false;
});

async function handleAiSimplify(message) {
  const text = (message.text || '').trim();
  if (!text) {
    return { success: false, error: 'Missing text payload' };
  }

  const { endpoint, model } = await getAiConfig(message.options);
  if (!endpoint) {
    return { success: false, error: 'No AI endpoint configured' };
  }

  const prompt = buildPrompt(text, message.context || '');

  try {
    const response = await dispatchRequest(endpoint, model, prompt);
    if (!response.success) {
      return response;
    }

    const simplified = (response.text || '').trim();
    if (!simplified) {
      return { success: false, error: 'Empty AI response' };
    }

    return { success: true, text: simplified };
  } catch (error) {
    console.error('Dumbify: AI fetch failed', error);
    return { success: false, error: error.message || 'Failed to contact AI endpoint' };
  }
}

async function handleAiSummarize(message) {
  const text = (message.text || '').trim();
  if (!text) {
    return { success: false, error: 'Missing text payload' };
  }

  const { endpoint, model } = await getAiConfig(message.options);
  if (!endpoint) {
    return { success: false, error: 'No AI endpoint configured' };
  }

  const prompt = buildSummaryPrompt(text);

  try {
    const response = await dispatchRequest(endpoint, model, prompt);
    if (!response.success) {
      return response;
    }

    const summary = (response.text || '').trim();
    if (!summary) {
      return { success: false, error: 'Empty AI summary response' };
    }

    return { success: true, text: summary };
  } catch (error) {
    console.error('Dumbify: AI summary failed', error);
    return { success: false, error: error.message || 'Failed to contact AI endpoint' };
  }
}

async function getAiConfig(overrides = {}) {
  const stored = await chrome.storage.sync.get(['aiEndpoint', 'aiModel']);
  return {
    endpoint: overrides.endpoint || stored.aiEndpoint || DEFAULT_AI_ENDPOINT,
    model: overrides.model || stored.aiModel || DEFAULT_AI_MODEL
  };
}

function buildPrompt(text, context) {
  const trimmedContext = (context || '').trim();
  const contextLine = trimmedContext ? `Context:\n"""${trimmedContext.slice(0, 300)}"""\n\n` : '';
  return `${contextLine}Rewrite the following passage in clear, simple language (grade 6 level). Preserve the original meaning and factual details. Respond with the rewritten passage only.\n\nText:\n"""${text}"""\n\nSimplified:`;
}

function buildSummaryPrompt(text) {
  return `Summarize the following content for a busy reader. Keep it under 5 bullet points or 120 words, plain language, highlight key takeaways. Respond with the summary only.\n\nContent:\n"""${text}"""\n\nSummary:`;
}

async function dispatchRequest(endpoint, model, prompt) {
  const headers = { 'Content-Type': 'application/json' };
  const body = buildRequestBody(endpoint, model, prompt);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), AI_REQUEST_TIMEOUT);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal
    });

    if (!res.ok) {
      return { success: false, error: `HTTP ${res.status}` };
    }

    const data = await res.json();
    const text = extractText(endpoint, data);
    return text ? { success: true, text } : { success: false, error: 'Could not parse AI response' };
  } catch (error) {
    if (error.name === 'AbortError') {
      return { success: false, error: 'AI request timed out' };
    }
    return { success: false, error: error.message || 'Fetch error' };
  } finally {
    clearTimeout(timeoutId);
  }
}

function buildRequestBody(endpoint, model, prompt) {
  const lowerEndpoint = endpoint.toLowerCase();

  if (lowerEndpoint.includes('/api/generate')) {
    const body = {
      prompt,
      stream: false,
      options: { temperature: 0.3 }
    };
    if (model) body.model = model;
    return body;
  }

  // Default to OpenAI-compatible chat format.
  const body = {
    messages: [
      {
        role: 'system',
        content: 'You simplify text to plain, easy language without changing meaning.'
      },
      {
        role: 'user',
        content: prompt
      }
    ],
    temperature: 0.3,
    max_tokens: 256
  };

  if (model) body.model = model;
  return body;
}

function extractText(endpoint, data) {
  if (!data) return '';
  const lowerEndpoint = endpoint.toLowerCase();

  if (lowerEndpoint.includes('/api/generate')) {
    if (typeof data.response === 'string') {
      return data.response;
    }
    if (typeof data.text === 'string') {
      return data.text;
    }
    return '';
  }

  if (Array.isArray(data.choices) && data.choices.length > 0) {
    const choice = data.choices[0];
    if (choice.message && typeof choice.message.content === 'string') {
      return choice.message.content;
    }
    if (typeof choice.text === 'string') {
      return choice.text;
    }
  }

  if (typeof data.text === 'string') {
    return data.text;
  }

  return '';
}
