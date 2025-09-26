class TextDumbifier {
  constructor() {
    this.isEnabled = false;
    this.originalTextMap = new Map();
    this.processedElements = new WeakSet();
    this.simplificationLevel = 'medium';
    this.isProcessing = false;
    this.observer = null;
    this.mutationTimeout = null;
    this.replacementCount = 0;
    this.debugMode = false;
    this.defaultSettings = {
      simplifyArticles: true,
      simplifyComments: true,
      simplifyUI: false,
      preserveFormatting: true,
      autoEnable: false,
      enableAI: false,
      aiEndpoint: 'http://localhost:11434/api/generate',
      aiModel: 'llama3'
    };
    this.settings = { ...this.defaultSettings };
    this.aiRequests = 0;
    this.aiRequestLimit = 20;
    this.summaryCache = null;
    this.summaryInFlight = null;
    this.skipWords = new Set();
    this.defaultSkipWords = ['react', 'jsx', 'typescript', 'javascript', 'component', 'components', 'props'];
    this.readabilityTargets = {
      basic: 3,
      medium: 9,
      advanced: 15
    };
    this.init();
  }

  async init() {
    try {
      await this.loadSettings();
      this.setupMessageListener();
      
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => {
          this.startObserver();
          if (this.isEnabled) {
            this.processPage({ resetCount: true });
          }
        });
      } else {
        this.startObserver();
        if (this.isEnabled) {
          this.processPage({ resetCount: true });
        }
      }
    } catch (error) {
      console.error('Dumbify: Init error', error);
    }
  }

  async loadSettings() {
    try {
      const keys = ['dumbifyEnabled', 'simplificationLevel', ...Object.keys(this.defaultSettings)];
      const result = await chrome.storage.sync.get(keys);

      this.settings = { ...this.defaultSettings };
      Object.keys(this.defaultSettings).forEach((key) => {
        if (Object.prototype.hasOwnProperty.call(result, key)) {
          this.settings[key] = result[key];
        }
      });

      this.simplificationLevel = result.simplificationLevel || 'medium';

      if (this.settings.autoEnable) {
        if (typeof result.dumbifyEnabled === 'boolean') {
          this.isEnabled = result.dumbifyEnabled !== false;
        } else {
          this.isEnabled = true;
        }
      } else {
        this.isEnabled = result.dumbifyEnabled === true;
      }
    } catch (error) {
      console.error('Dumbify: Failed to load settings', error);
      this.isEnabled = false;
      this.simplificationLevel = 'medium';
      this.settings = { ...this.defaultSettings };
    }
  }

  setupMessageListener() {
    chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
      if (request.action === 'toggle') {
        this.toggle();
        sendResponse({ enabled: this.isEnabled });
      } else if (request.action === 'setLevel') {
        this.simplificationLevel = request.level;
        chrome.storage.sync.set({ simplificationLevel: request.level }).catch(() => {});
        if (this.isEnabled) {
          this.processedElements = new WeakSet();
          this.resimplifyExistingNodes();
          this.processPage({ resetCount: false });
        }
        sendResponse({ success: true });
      } else if (request.action === 'settingsUpdated') {
        this.applySettings(request.settings || {});
        if (typeof request.settings?.dumbifyEnabled === 'boolean') {
          this.isEnabled = request.settings.dumbifyEnabled;
        }
        if (this.isEnabled) {
          this.processedElements = new WeakSet();
          this.resimplifyExistingNodes();
          this.processPage({ resetCount: false });
        }
        sendResponse({ success: true });
      } else if (request.action === 'summarizePage') {
        this.generateSummary(request.forceRefresh === true)
          .then(summary => sendResponse({ success: true, summary }))
          .catch(error => {
            console.error('Dumbify: summary error', error);
            sendResponse({ success: false, error: error?.message || 'Unable to summarize' });
          });
      } else if (request.action === 'getStatus') {
        sendResponse({
          enabled: this.isEnabled,
          level: this.simplificationLevel,
          settings: this.settings
        });
      }
      return true;
    });
  }

  toggle() {
    this.isEnabled = !this.isEnabled;
    chrome.storage.sync.set({ dumbifyEnabled: this.isEnabled }).catch(() => {});
    
    if (this.isEnabled) {
      this.showNotification('Dumbify activated! Simplifying text...');
      this.processPage({ resetCount: true });
    } else {
      const restored = this.restorePage({ silent: true });
      if (restored > 0) {
        this.showNotification(`Dumbify deactivated. Restored ${restored} text snippets.`);
      } else {
        this.showNotification('Dumbify deactivated.');
      }
    }
  }

  showNotification(message) {
    const existing = document.getElementById('dumbify-notification');
    if (existing) existing.remove();
    
    const notification = document.createElement('div');
    notification.id = 'dumbify-notification';
    notification.textContent = message;
    notification.style.cssText = `
      position: fixed;
      top: 20px;
      right: 20px;
      background: #4285f4;
      color: white;
      padding: 12px 20px;
      border-radius: 8px;
      font-family: -apple-system, system-ui, sans-serif;
      font-size: 14px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.2);
      z-index: 999999;
      animation: slideIn 0.3s ease-out;
    `;
    
    if (!document.getElementById('dumbify-notification-style')) {
      const style = document.createElement('style');
      style.id = 'dumbify-notification-style';
      style.textContent = `
        @keyframes slideIn {
          from { transform: translateX(100%); opacity: 0; }
          to { transform: translateX(0); opacity: 1; }
        }
      `;
      document.head.appendChild(style);
    }
    document.body.appendChild(notification);
    
    setTimeout(() => notification.remove(), 3000);
  }

  startObserver() {
    if (this.observer) return;
    
    this.observer = new MutationObserver((mutations) => {
      if (!this.isEnabled || this.isProcessing) return;

      if (this.mutationTimeout) clearTimeout(this.mutationTimeout);

      this.mutationTimeout = setTimeout(() => {
        const nodesToProcess = new Set();
        let hasSignificantChanges = false;

        const minLength = this.settings.simplifyUI ? 6 : 30;

        mutations.forEach((mutation) => {
          if (mutation.type === 'childList') {
            mutation.addedNodes.forEach((node) => {
              if (node.nodeType === Node.ELEMENT_NODE) {
                const textContent = node.textContent || '';
                if (textContent.trim().length >= minLength && !this.isExcluded(node)) {
                  nodesToProcess.add(node);
                  hasSignificantChanges = true;
                }
              }
            });

            mutation.removedNodes.forEach((node) => {
              this.cleanupRemovedNode(node);
            });
          } else if (mutation.type === 'characterData') {
            const target = mutation.target;
            if (target && target.nodeType === Node.TEXT_NODE) {
              const parent = target.parentElement;
              if (parent && parent.isConnected && !this.isExcluded(parent, { skipLengthCheck: true })) {
                nodesToProcess.add(parent);
                hasSignificantChanges = true;
              }
            }
          }
        });

        if (hasSignificantChanges && nodesToProcess.size > 0) {
          this.processMutations(Array.from(nodesToProcess));
        }
      }, 300);
    });

    if (document.body) {
      this.buildPageSkipList();
      this.observer.observe(document.body, {
        childList: true,
        subtree: true,
        characterData: true,
        characterDataOldValue: false
      });
    }
  }

  processMutations(nodes) {
    requestAnimationFrame(() => {
      nodes.forEach(node => {
        if (!node) return;

        if (node.nodeType === Node.TEXT_NODE) {
          const parent = node.parentElement;
          if (parent && parent.isConnected) {
            this.processElement(parent);
          }
          return;
        }

        if (node.isConnected) {
          this.processElement(node);
        }
      });
    });
  }

  processPage({ resetCount = false } = {}) {
    if (this.isProcessing) return;

    this.buildPageSkipList();

    if (resetCount) {
      this.restorePage({ silent: true });
      this.aiRequests = 0;
    }

    this.isProcessing = true;
    this.processedElements = new WeakSet();
    if (resetCount) {
      this.replacementCount = 0;
      this.summaryCache = null;
      this.summaryInFlight = null;
    }

    const elements = this.getTextElements();
    const totalElements = elements.length;

    if (totalElements === 0) {
      this.isProcessing = false;
      return;
    }

    const chunkSize = 10;
    let processed = 0;

    const schedule = window.requestIdleCallback
      ? (cb) => window.requestIdleCallback(cb, { timeout: 100 })
      : (cb) => setTimeout(cb, 16);

    const processChunk = () => {
      const chunk = elements.slice(processed, processed + chunkSize);

      chunk.forEach(element => {
        if (element.isConnected) {
          this.processElement(element);
        }
      });

      processed += chunk.length;

      if (processed < totalElements) {
        schedule(processChunk);
      } else {
        this.isProcessing = false;

        if (resetCount && this.replacementCount > 0) {
          this.showNotification(`Simplified ${this.replacementCount} parts of the page! 🎉`);
          console.log(`Dumbify: Total replacements made: ${this.replacementCount}`);
        }
      }
    };

    schedule(processChunk);
  }

  resimplifyExistingNodes() {
    const priorCount = this.replacementCount;
    let updates = 0;
    this.aiRequests = 0;

    this.originalTextMap.forEach((record, textNode) => {
      if (!textNode || !record) {
        return;
      }

      if (!textNode.isConnected) {
        this.originalTextMap.delete(textNode);
        return;
      }

      const fresh = this.simplifyText(record.original);

      if (fresh !== record.lastOutput) {
        textNode.textContent = fresh;
        record.lastOutput = fresh;
        record.parent = textNode.parentElement;
        record.aiFailure = null;
        record.aiPending = false;
        record.aiOriginal = null;
        updates += 1;
      }

      this.originalTextMap.set(textNode, record);
      this.maybeRequestAIRewrite(textNode, record);
    });

    this.replacementCount = priorCount;
    return updates;
  }

  processElement(element) {
    if (!element || !element.isConnected || this.processedElements.has(element) || this.isExcluded(element, { skipLengthCheck: true })) {
      return;
    }
    if (!this.isVisible(element)) return;
    
    const walker = document.createTreeWalker(
      element,
      NodeFilter.SHOW_TEXT,
      {
        acceptNode: (node) => {
          const text = node.textContent || '';
          if (text.trim().length < 20) return NodeFilter.FILTER_REJECT;
          
          const parent = node.parentElement;
          if (!parent || this.isExcluded(parent, { skipLengthCheck: true })) return NodeFilter.FILTER_REJECT;
          
          if (parent.isContentEditable) return NodeFilter.FILTER_REJECT;
          
          return NodeFilter.FILTER_ACCEPT;
        }
      }
    );

    const textNodes = [];
    let node;
    while (node = walker.nextNode()) {
      textNodes.push(node);
    }

    textNodes.forEach(textNode => this.processTextNode(textNode));
    if (textNodes.length > 0) {
      this.processedElements.add(element);
    }
  }

  processTextNode(textNode) {
    if (!textNode || !textNode.parentElement) return;

    const parent = textNode.parentElement;
    let currentText = textNode.textContent || '';
    const minLength = this.settings.simplifyUI ? 5 : 12;
    if (currentText.trim().length < minLength) return;

    let record = this.originalTextMap.get(textNode);
    if (!record || record.parent !== parent) {
      record = {
        original: currentText,
        lastOutput: currentText,
        parent,
        aiOriginal: null,
        aiPending: false,
        aiFailure: null
      };
    } else {
      if (currentText !== record.lastOutput && currentText !== record.original) {
        // Underlying page content changed; treat new text as the original baseline.
        record.original = currentText;
        record.lastOutput = currentText;
        record.aiOriginal = null;
        record.aiPending = false;
        record.aiFailure = null;
      } else if (currentText === record.lastOutput && record.original !== record.lastOutput) {
        // Already simplified by us; skip reprocessing to avoid loops.
        this.originalTextMap.set(textNode, record);
        return;
      }
    }

    const simplifiedText = this.simplifyText(record.original);

    if (simplifiedText !== record.original) {
      textNode.textContent = simplifiedText;
      record.lastOutput = simplifiedText;
      record.parent = parent;
      if (parent) {
        parent.dataset.dumbifyProcessed = '1';
        parent.style.setProperty('--dumbify-processed', '1');
      }
    } else {
      record.lastOutput = record.original;
    }

    this.originalTextMap.set(textNode, record);

    this.maybeRequestAIRewrite(textNode, record);
  }

  simplifyText(text) {
    if (!text || text.trim().length < 12) return text;

    let simplified = text;
    simplified = this.applyPhraseReplacements(simplified);
    const replacements = this.getReplacements();
    let localReplacements = 0;

    replacements.forEach(([complex, simple]) => {
      const regex = new RegExp(`\\b${this.escapeRegex(complex)}(ing|ed|es|s)?\\b`, 'gi');
      simplified = simplified.replace(regex, (match, suffix = '') => {
        if (this.shouldSkipPhrase(match)) {
          return match;
        }
        const replacement = this.formatReplacement(simple, suffix, match);
        if (replacement !== match) {
          localReplacements++;
          this.replacementCount++;
          return replacement;
        }
        return match;
      });
    });

    if (this.simplificationLevel !== 'basic') {
      const beforeStructure = simplified;
      simplified = this.simplifyStructure(simplified);
      if (beforeStructure !== simplified) {
        localReplacements++;
        this.replacementCount++;
      }
    }

    if (this.simplificationLevel === 'advanced') {
      simplified = this.aggressiveSimplify(simplified);
    } else if (this.simplificationLevel === 'medium') {
      simplified = this.moderateSimplify(simplified);
    }

    if (this.simplificationLevel !== 'basic') {
      simplified = this.applyPhraseReplacements(simplified);
    }

    simplified = this.ensureReadabilityGain(text, simplified);

    if (this.debugMode && localReplacements > 0) {
      console.log(`Dumbify: Made ${localReplacements} replacements in text chunk`);
    }

    return simplified;
  }

  getReplacements() {
    const basic = [
      ['utilize', 'use'],
      ['facilitate', 'help'],
      ['leverage', 'use'],
      ['complexity', 'difficulty'],
      ['complicated', 'hard'],
      ['demonstrate', 'show'],
      ['implement', 'do'],
      ['subsequently', 'then'],
      ['therefore', 'so'],
      ['however', 'but'],
      ['nevertheless', 'but still'],
      ['furthermore', 'also'],
      ['moreover', 'also'],
      ['consequently', 'so'],
      ['accordingly', 'so'],
      ['approximately', 'about'],
      ['numerous', 'many'],
      ['substantial', 'big'],
      ['adequate', 'enough'],
      ['equivalent', 'same as'],
      ['individual', 'person'],
      ['obtain', 'get'],
      ['purchase', 'buy'],
      ['construct', 'build'],
      ['commence', 'start'],
      ['terminate', 'end'],
      ['previous', 'before'],
      ['subsequent', 'after'],
      ['additional', 'more'],
      ['alternative', 'other'],
      ['maximum', 'most'],
      ['minimum', 'least'],
      ['optimum', 'best'],
      ['utilization', 'use'],
      ['maximize', 'make the most of'],
      ['efficient', 'works well'],
      ['effective', 'works'],
      ['beneficial', 'good for'],
      ['detrimental', 'bad for'],
      ['insufficient', 'not enough'],
      ['excessive', 'too much'],
      ['participate', 'take part'],
      ['collaborate', 'work together'],
      ['investigate', 'look into'],
      ['examine', 'look at'],
      ['analyze', 'study'],
      ['evaluate', 'judge'],
      ['determine', 'find out'],
      ['establish', 'set up'],
      ['maintain', 'keep up'],
      ['modify', 'change'],
      ['enhance', 'make better'],
      ['require', 'need'],
      ['provide', 'give'],
      ['indicate', 'show'],
      ['suggest', 'hint'],
      ['recommend', 'advise'],
      ['regarding', 'about'],
      ['concerning', 'about'],
      ['accomplish', 'finish'],
      ['achieve', 'reach'],
      ['acquire', 'get'],
      ['assist', 'help'],
      ['attempt', 'try'],
      ['contribute', 'add to'],
      ['develop', 'grow'],
      ['discover', 'find'],
      ['eliminate', 'get rid of'],
      ['ensure', 'make sure'],
      ['identify', 'name'],
      ['inform', 'tell'],
      ['initiate', 'start'],
      ['locate', 'find'],
      ['notify', 'tell'],
      ['operate', 'run'],
      ['perform', 'do'],
      ['possess', 'have'],
      ['proceed', 'go on'],
      ['receive', 'get'],
      ['referred to as', 'called'],
      ['remain', 'stay'],
      ['remove', 'take away'],
      ['request', 'ask for'],
      ['resolve', 'solve'],
      ['respond', 'answer'],
      ['retain', 'keep'],
      ['select', 'pick'],
      ['submit', 'send in'],
      ['transmit', 'send'],
      ['verify', 'check']
    ];

    const medium = [
      ...basic,
      ['methodology', 'method'],
      ['comprehensive', 'complete'],
      ['fundamental', 'basic'],
      ['significant', 'big'],
      ['appropriate', 'right'],
      ['particular', 'specific'],
      ['perspective', 'view'],
      ['consideration', 'thought'],
      ['opportunity', 'chance'],
      ['circumstances', 'situation'],
      ['characteristics', 'traits'],
      ['requirements', 'needs'],
      ['specifications', 'details'],
      ['components', 'parts'],
      ['objectives', 'goals'],
      ['priorities', 'what matters most'],
      ['principles', 'basic rules'],
      ['procedures', 'steps'],
      ['techniques', 'methods'],
      ['strategies', 'plans'],
      ['solutions', 'answers'],
      ['advantages', 'benefits'],
      ['disadvantages', 'drawbacks'],
      ['implications', 'what this means'],
      ['consequences', 'results'],
      ['observations', 'things noticed'],
      ['recommendations', 'suggestions'],
      ['conclusions', 'endings'],
      ['clarify', 'explain'],
      ['illustrate', 'show'],
      ['interpret', 'explain'],
      ['prioritize', 'focus on'],
      ['allocate', 'set aside'],
      ['sufficient', 'enough'],
      ['efficiently', 'quickly'],
      ['effectively', 'well'],
      ['collaboration', 'teamwork'],
      ['innovation', 'new idea'],
      ['iteration', 'repeat'],
      ['integration', 'joining together'],
      ['alignment', 'match'],
      ['trade-off', 'balance'],
      ['stakeholder', 'person involved']
    ];

    const advanced = [
      ...medium,
      ['paradigm', 'model'],
      ['infrastructure', 'basic setup'],
      ['implementation', 'putting in place'],
      ['optimization', 'making the best'],
      ['systematically', 'step by step'],
      ['predominantly', 'mostly'],
      ['substantially', 'largely'],
      ['significantly', 'importantly'],
      ['specifically', 'exactly'],
      ['particularly', 'especially'],
      ['fundamentally', 'basically'],
      ['theoretically', 'in theory'],
      ['practically', 'in practice'],
      ['potentially', 'possibly'],
      ['presumably', 'probably'],
      ['apparently', 'seems like'],
      ['obviously', 'clearly'],
      ['undoubtedly', 'surely'],
      ['certainly', 'surely'],
      ['definitely', 'for sure'],
      ['absolutely', 'completely'],
      ['relatively', 'somewhat'],
      ['comparatively', 'by comparison'],
      ['alternatively', 'instead'],
      ['simultaneously', 'at the same time'],
      ['instantaneously', 'instantly'],
      ['immediately', 'right away'],
      ['eventually', 'in time'],
      ['ultimately', 'finally'],
      ['initially', 'first'],
      ['originally', 'at first'],
      ['currently', 'now'],
      ['presently', 'now'],
      ['recently', 'lately'],
      ['previously', 'before'],
      ['formerly', 'used to be'],
      ['granular', 'detailed'],
      ['synergy', 'teamwork'],
      ['holistic', 'complete'],
      ['robust', 'strong'],
      ['resilient', 'strong'],
      ['scalable', 'easy to grow'],
      ['modular', 'built in parts'],
      ['monolithic', 'single block'],
      ['orchestrate', 'coordinate'],
      ['facilitate', 'make easier'],
      ['deprioritize', 'delay'],
      ['expedite', 'speed up'],
      ['articulate', 'say'],
      ['synthesize', 'combine'],
      ['architect', 'design'],
      ['artifact', 'item'],
      ['methodology', 'method'],
      ['ideation', 'idea making'],
      ['ideate', 'brainstorm'],
      ['learnings', 'lessons'],
      ['enablement', 'help'],
      ['retrospective', 'look back'],
      ['deviation', 'difference'],
      ['delineate', 'show'],
      ['enumerate', 'list'],
      ['augment', 'add to'],
      ['diminish', 'shrink'],
      ['mitigate', 'reduce'],
      ['escalate', 'raise'],
      ['prioritization', 'ranking'],
      ['dependency', 'needed thing'],
      ['granularity', 'detail'],
      ['compliance', 'following rules'],
      ['propagate', 'spread'],
      ['deprecate', 'phase out'],
      ['instrumentation', 'tracking tools']
    ];

    switch (this.simplificationLevel) {
      case 'basic': return basic;
      case 'advanced': return advanced;
      default: return medium;
    }
  }

  simplifyStructure(text) {
    let simplified = text;

    const structuralReplacements = this.getPhraseReplacements('structure');
    structuralReplacements.forEach(({ pattern, replacement }) => {
      simplified = simplified.replace(pattern, (match) => {
        if (this.shouldSkipPhrase(match)) {
          return match;
        }
        return this.matchReplacementCase(match, replacement);
      });
    });

    simplified = this.breakUpLongSentences(simplified, this.simplificationLevel === 'advanced');

    return simplified;
  }

  maybeRequestAIRewrite(textNode, record) {
    if (!this.settings.enableAI) return;
    if (!textNode || !textNode.isConnected) return;
    if (!record || record.aiPending) return;
    if (!record.original || record.original.trim().length < 40) return;
    if (record.aiFailure === record.original) return;
    if (this.aiRequests >= this.aiRequestLimit) return;

    record.aiPending = true;
    record.aiOriginal = record.original;
    record.aiFailure = null;
    this.originalTextMap.set(textNode, record);

    const request = {
      text: record.original,
      context: this.getNodeContext(textNode),
      options: {
        endpoint: this.settings.aiEndpoint,
        model: this.settings.aiModel
      }
    };

    this.aiRequests += 1;

    this.callAISimplifier(request)
      .then((response) => {
        record.aiPending = false;

        if (!response || !response.success) {
          record.aiFailure = record.original;
          this.originalTextMap.set(textNode, record);
          return;
        }

        if (record.aiOriginal !== record.original) {
          // Baseline changed while awaiting AI; ignore this result.
          this.originalTextMap.set(textNode, record);
          return;
        }

        const cleaned = this.sanitizeAIResponse(response.text, record.original);
        if (!cleaned || cleaned === record.original) {
          record.aiFailure = record.original;
          this.originalTextMap.set(textNode, record);
          return;
        }

        if (!textNode.isConnected) {
          this.originalTextMap.set(textNode, record);
          return;
        }

        textNode.textContent = cleaned;
        record.lastOutput = cleaned;
        record.parent = textNode.parentElement;
        record.aiFailure = null;
        this.replacementCount += 1;
        this.originalTextMap.set(textNode, record);
      })
      .catch(() => {
        record.aiPending = false;
        record.aiFailure = record.original;
        this.originalTextMap.set(textNode, record);
      });
  }

  callAISimplifier(payload) {
    return this.callAI('aiSimplify', payload);
  }

  callAISummary(payload) {
    return this.callAI('aiSummarize', payload);
  }

  callAI(action, payload = {}) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ action, ...payload }, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ success: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(response);
        });
      } catch (error) {
        resolve({ success: false, error: error.message });
      }
    });
  }

  getNodeContext(textNode) {
    const parent = textNode.parentElement;
    if (!parent) return '';
    const text = parent.textContent || '';
    return text.trim().slice(0, 400);
  }

  sanitizeAIResponse(text, original) {
    if (!text || typeof text !== 'string') return '';
    let cleaned = text.trim();

    // Strip markdown code fences or quote wrappers the model might add.
    cleaned = cleaned.replace(/^```[a-z]*\s*/i, '').replace(/```$/i, '');
    cleaned = cleaned.replace(/^"|"$/g, '');

    if (!cleaned) return '';

    // Avoid wildly longer responses than the source.
    if (cleaned.length > original.length * 1.5) {
      cleaned = cleaned.slice(0, Math.ceil(original.length * 1.5));
    }

    return cleaned;
  }

  formatReplacement(simple, suffix, originalToken) {
    const inflected = this.inflectSimpleWord(simple, suffix);
    return this.matchReplacementCase(originalToken, inflected);
  }

  inflectSimpleWord(simple, suffix) {
    if (!suffix) return simple;

    const lowerSuffix = suffix.toLowerCase();
    const base = simple;

    switch (lowerSuffix) {
      case 's':
        if (base.endsWith('s') || base.endsWith('x') || base.endsWith('z') || base.endsWith('ch') || base.endsWith('sh')) {
          return `${base}es`;
        }
        if (base.endsWith('y') && !/[aeiou]y$/i.test(base)) {
          return `${base.slice(0, -1)}ies`;
        }
        return `${base}s`;
      case 'es':
        if (base.endsWith('y') && !/[aeiou]y$/i.test(base)) {
          return `${base.slice(0, -1)}ies`;
        }
        return `${base}es`;
      case 'ed':
        if (base.endsWith('e')) {
          return `${base}d`;
        }
        if (base.endsWith('y') && !/[aeiou]y$/i.test(base)) {
          return `${base.slice(0, -1)}ied`;
        }
        return `${base}ed`;
      case 'ing':
        if (base.endsWith('ie')) {
          return `${base.slice(0, -2)}ying`;
        }
        if (base.endsWith('e') && base.length > 2) {
          return `${base.slice(0, -1)}ing`;
        }
        return `${base}ing`;
      default:
        return `${base}${suffix}`;
    }
  }

  matchReplacementCase(originalToken, replacement) {
    if (!originalToken) return replacement;
    const token = originalToken.trim();
    if (!token) return replacement;

    if (token.toUpperCase() === token) {
      return replacement.toUpperCase();
    }
    if (token[0] === token[0].toUpperCase()) {
      return replacement[0].toUpperCase() + replacement.slice(1);
    }
    return replacement;
  }

  async generateSummary(forceRefresh = false) {
    if (this.summaryInFlight && !forceRefresh) {
      return this.summaryInFlight;
    }

    const pageText = this.collectPageText();
    if (!pageText) {
      const emptySummary = {
        text: 'Nothing here needs dumbing down. 😎',
        source: 'basic',
        createdAt: Date.now()
      };
      this.summaryCache = emptySummary;
      return emptySummary;
    }

    const sourceKey = pageText.slice(0, 1000);
    if (!forceRefresh && this.summaryCache && this.summaryCache.sourceKey === sourceKey) {
      return this.summaryCache;
    }

    const execute = async () => {
      let summaryText = '';
      let source = 'basic';

      if (this.settings.enableAI) {
        try {
          const response = await this.callAISummary({
            text: pageText,
            options: {
              endpoint: this.settings.aiEndpoint,
              model: this.settings.aiModel
            }
          });

          if (response && response.success && response.text) {
            summaryText = response.text.trim();
            source = 'ai';
          }
        } catch (error) {
          console.warn('Dumbify: AI summary failed, falling back', error);
        }
      }

      if (!summaryText) {
        summaryText = this.basicSummarize(pageText, 3);
        source = 'basic';
      }

      summaryText = this.normalizeSummaryText(summaryText);

      const result = {
        text: summaryText,
        source,
        sourceKey,
        createdAt: Date.now()
      };
      this.summaryCache = result;
      this.summaryInFlight = null;
      return result;
    };

    const promise = execute().catch((error) => {
      this.summaryInFlight = null;
      throw error;
    });

    this.summaryInFlight = promise;
    return promise;
  }

  collectPageText(maxChars = 4000) {
    const elements = this.getTextElements();
    if (!elements || elements.length === 0) return '';

    const chunks = [];
    const seenKeys = new Set();
    let total = 0;

    for (const element of elements) {
      if (!element || !element.isConnected) continue;
      if (!this.isVisible(element)) continue;
      if (this.shouldSkipForSummary(element)) continue;

      const text = (element.textContent || '').replace(/\s+/g, ' ').trim();
      if (text.length < 40) continue;

      const key = text.slice(0, 120).toLowerCase();
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const trimmed = text.length > 600 ? text.slice(0, 600) : text;

      chunks.push(trimmed);
      total += trimmed.length;
      if (total >= maxChars || chunks.length >= 12) break;
    }

    if (chunks.length === 0) return '';

    const combined = chunks.join(' ');
    return combined.length > maxChars ? combined.slice(0, maxChars) : combined;
  }

  basicSummarize(text, sentenceCount = 3) {
    const cleaned = (text || '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return '';

    const sentences = cleaned
      .split(/(?<=[.!?])\s+/)
      .map(sentence => sentence.trim())
      .filter(Boolean);

    const picked = sentences.slice(0, sentenceCount).map(sentence => this.truncateSentence(sentence));
    return picked.map(sentence => `- ${sentence}`).join('\n');
  }

  normalizeSummaryText(text) {
    if (!text) return '';
    const cleaned = text.replace(/\r/g, '').trim();
    if (!cleaned) return '';

    const rawLines = cleaned.split(/\n+/).map(line => line.trim()).filter(Boolean);

    if (rawLines.length > 0 && rawLines.every(line => /^[-•*]/.test(line))) {
      return rawLines.map(line => `- ${line.replace(/^[-•*]\s*/, '')}`).join('\n');
    }

    const sentences = cleaned
      .split(/(?<=[.!?])\s+/)
      .map(sentence => sentence.trim())
      .filter(Boolean);

    const picked = sentences.slice(0, 5).map(sentence => this.truncateSentence(sentence));
    if (picked.length === 0) {
      return cleaned;
    }

    return picked.map(sentence => `- ${sentence}`).join('\n');
  }

  truncateSentence(sentence, maxLength = 190) {
    if (!sentence) return '';
    if (sentence.length <= maxLength) return sentence;

    const trimmed = sentence.slice(0, maxLength);
    const lastSpace = trimmed.lastIndexOf(' ');
    const cutoff = lastSpace > 120 ? trimmed.slice(0, lastSpace) : trimmed;
    return `${cutoff.replace(/[,:;\-\s]+$/, '')}…`;
  }

  applySettings(newSettings = {}) {
    if (!newSettings || typeof newSettings !== 'object') {
      return;
    }

    const previousAutoEnable = this.settings.autoEnable;

    Object.keys(this.defaultSettings).forEach((key) => {
      if (Object.prototype.hasOwnProperty.call(newSettings, key)) {
        this.settings[key] = newSettings[key];
      }
    });

    if (Object.prototype.hasOwnProperty.call(newSettings, 'simplificationLevel')) {
      this.simplificationLevel = newSettings.simplificationLevel || this.simplificationLevel;
    }

    if (Object.prototype.hasOwnProperty.call(newSettings, 'autoEnable')) {
      const becameEnabled = !previousAutoEnable && this.settings.autoEnable;
      if (becameEnabled && !this.isEnabled) {
        this.isEnabled = true;
        chrome.storage.sync.set({ dumbifyEnabled: true }).catch(() => {});
      }
    }

    if (!this.settings.enableAI) {
      this.aiRequests = 0;
    }

    this.summaryCache = null;
    this.summaryInFlight = null;
    this.buildPageSkipList();
  }

  restorePage({ silent = false } = {}) {
    let restoredCount = 0;

    this.originalTextMap.forEach((record, node) => {
      if (!node || !record) return;

      if (node.isConnected && typeof record.original === 'string') {
        if (node.textContent !== record.original) {
          node.textContent = record.original;
          restoredCount++;
        }
      }

      if (record.parent) {
        record.parent.style.removeProperty('--dumbify-processed');
        if (record.parent.dataset && record.parent.dataset.dumbifyProcessed) {
          delete record.parent.dataset.dumbifyProcessed;
        }
      }
    });

    this.originalTextMap.clear();
    this.processedElements = new WeakSet();
    this.replacementCount = 0;
    this.aiRequests = 0;
    this.summaryCache = null;
    this.summaryInFlight = null;

    if (!silent && restoredCount > 0) {
      this.showNotification(`Restored ${restoredCount} text snippets`);
    }

    return restoredCount;
  }

  getTextElements() {
    const selectors = [
      'p', 'li', 'td', 'th', 'blockquote',
      'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'article', 'section', 'main', 'aside',
      '.content', '.article', '.post', '.entry', '.text',
      '[role="article"]', '[role="main"]', '[role="contentinfo"]'
    ];

    if (this.settings.simplifyUI) {
      selectors.push('button', '[role="button"]', '[aria-label]', 'label', 'a[role="button"]', 'a.button', 'a.menu-item', 'a.nav-link');
    }
    
    const elements = [];
    const seen = new Set();
    
    selectors.forEach(selector => {
      try {
        document.querySelectorAll(selector).forEach(el => {
          if (!seen.has(el) && !this.isExcluded(el) && this.isVisible(el)) {
            seen.add(el);
            elements.push(el);
          }
        });
      } catch (e) {}
    });
    
    return elements.sort((a, b) => {
      const position = a.compareDocumentPosition(b);
      if (position & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (position & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });
  }

  isExcluded(element, options = {}) {
    const { skipLengthCheck = false } = options;

    if (!element || !element.tagName) return true;
    
    const excludedTags = ['SCRIPT', 'STYLE', 'NOSCRIPT', 'CODE', 'PRE', 'KBD', 'SAMP', 'VAR'];
    if (excludedTags.includes(element.tagName)) return true;
    
    if (element.isContentEditable || element.contentEditable === 'true') return true;
    
    const excludedAttrs = ['data-react', 'data-reactroot', 'data-reactid'];
    if (excludedAttrs.some(attr => element.hasAttribute(attr))) return true;
    
    const className = (element.className || '').toString().toLowerCase();
    const id = (element.id || '').toLowerCase();
    
    const alwaysExcludedTerms = ['code', 'syntax', 'highlight'];
    if (alwaysExcludedTerms.some(term => className.includes(term) || id.includes(term))) return true;

    if (!this.settings.simplifyUI) {
      const uiTerms = ['nav', 'menu', 'sidebar', 'header', 'footer', 'toolbar'];
      if (uiTerms.some(term => className.includes(term) || id.includes(term))) return true;
      const uiTags = ['NAV', 'HEADER', 'FOOTER', 'ASIDE'];
      if (uiTags.includes(element.tagName)) return true;
    }

    if (!this.settings.simplifyComments) {
      const commentTerms = ['comment', 'reply', 'discussion', 'thread', 'feedback', 'review'];
      if (commentTerms.some(term => className.includes(term) || id.includes(term))) return true;
      const commentContainer = element.closest('.comment, .comments, .discussion, .replies, [data-test="comment"], [role="comment"]');
      if (commentContainer && commentContainer !== document.body) return true;
    }

    if (!this.settings.simplifyArticles) {
      const articleContainer = element.closest('article, [role="article"], .article, .post, .entry, .story, .content');
      if (articleContainer && articleContainer !== document.body) return true;
    }
    
    if (!skipLengthCheck) {
      const text = element.textContent || '';
      const minLength = this.settings.simplifyUI ? 6 : 18;
      if (text.trim().length < minLength) return true;
    }
    
    return false;
  }

  isVisible(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;

    if (element.closest('template, [hidden], [aria-hidden="true"], [inert]')) {
      return false;
    }

    const style = window.getComputedStyle(element);
    if (!style || style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || parseFloat(style.opacity || '1') === 0) {
      return false;
    }

    const hasGeometry = element.getClientRects && element.getClientRects().length > 0;

    if (!hasGeometry && element.offsetParent === null && style.position !== 'fixed' && style.position !== 'sticky') {
      return false;
    }

    return true;
  }

  shouldSkipForSummary(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return false;

    if (element.closest('nav, header, footer, aside, [role="navigation"], [role="banner"], [role="complementary"], [role="contentinfo"]')) {
      return true;
    }

    return false;
  }

  cleanupRemovedNode(node) {
    if (!node) return;

    if (node.nodeType === Node.TEXT_NODE) {
      this.originalTextMap.delete(node);
      return;
    }

    if (node.nodeType === Node.ELEMENT_NODE) {
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      let current;
      while ((current = walker.nextNode())) {
        this.originalTextMap.delete(current);
      }
    }
  }

  buildPageSkipList() {
    const skip = new Set(this.defaultSkipWords);

    const title = (document.title || '').trim();
    this.extractSkipTerms(title).forEach(term => skip.add(term));

    const metaKeywords = document.querySelector('meta[name="keywords"]');
    if (metaKeywords && metaKeywords.content) {
      this.extractSkipTerms(metaKeywords.content).forEach(term => skip.add(term));
    }

    const prominentHeadings = Array.from(document.querySelectorAll('header h1, main h1, main h2')).slice(0, 6);
    prominentHeadings.forEach((heading) => {
      this.extractSkipTerms(heading.textContent || '').forEach(term => skip.add(term));
    });

    this.skipWords = skip;
  }

  extractSkipTerms(text) {
    if (!text) return [];
    const terms = new Set();
    const candidates = text.match(/[A-Z][A-Za-z0-9\-]{2,}/g);
    if (!candidates) return [];
    candidates.forEach((word) => {
      const lowered = word.toLowerCase();
      if (lowered.length <= 2) return;
      terms.add(lowered);
    });
    return Array.from(terms);
  }

  applyPhraseReplacements(text) {
    let output = text;
    const replacements = this.getPhraseReplacements('general');
    replacements.forEach(({ pattern, replacement }) => {
      output = output.replace(pattern, (match) => {
        if (this.shouldSkipPhrase(match)) {
          return match;
        }
        return this.matchReplacementCase(match, replacement);
      });
    });
    return output;
  }

  getPhraseReplacements(type = 'general') {
    const basePhrases = [
      ['due to the fact that', 'because'],
      ['in order to', 'to'],
      ['with regard to', 'about'],
      ['at the present time', 'now'],
      ['in the near future', 'soon'],
      ['in the event that', 'if'],
      ['on account of', 'because of'],
      ['for the purpose of', 'to'],
      ['in spite of', 'despite'],
      ['as a result of', 'because of'],
      ['in accordance with', 'following'],
      ['in conjunction with', 'along with'],
      ['with the exception of', 'except'],
      ['in lieu of', 'instead of'],
      ['prior to', 'before'],
      ['subsequent to', 'after'],
      ['in close proximity to', 'near'],
      ['in light of the fact that', 'because'],
      ['at this point in time', 'now'],
      ['as per', 'as'],
      ['commensurate with', 'matching'],
      ['with respect to', 'about'],
      ['heretofore', 'until now'],
      ['hereinafter', 'later'],
      ['a large number of', 'many'],
      ['a vast number of', 'many'],
      ['a small number of', 'few'],
      ['the majority of', 'most'],
      ['an insignificant number of', 'few'],
      ['in my opinion', 'I think'],
      ['from my perspective', 'I think'],
      ['it is important to note that', 'note that'],
      ['it should be noted that', 'note that'],
      ['it is worth mentioning that', 'also'],
      ['for all intents and purposes', 'basically'],
      ['at the end of the day', 'ultimately'],
      ['in this day and age', 'nowadays'],
      ['each and every', 'every'],
      ['first and foremost', 'first'],
      ['few and far between', 'rare']
    ];

    const mediumExtras = [
      ['is able to', 'can'],
      ['is capable of', 'can'],
      ['has the ability to', 'can'],
      ['make use of', 'use'],
      ['perform an analysis of', 'analyze'],
      ['provide assistance', 'help'],
      ['reach a conclusion', 'decide'],
      ['play a role in', 'helps'],
      ['serves as', 'is'],
      ['occurring at this time', 'happening now']
    ];

    const advancedExtras = [
      ['the fact that', 'that'],
      ['it is possible to', 'you can'],
      ['it is necessary to', 'you must'],
      ['it is essential to', 'must'],
      ['this means that', 'so'],
      ['for the reason that', 'because'],
      ['in order for', 'for'],
      ['with the purpose of', 'to'],
      ['in relation to', 'about'],
      ['the manner in which', 'how'],
      ['despite the fact that', 'although'],
      ['a considerable amount of', 'a lot of'],
      ['a significant number of', 'many']
    ];

    let chosen = basePhrases;
    if (this.simplificationLevel === 'medium') {
      chosen = [...basePhrases, ...mediumExtras];
    } else if (this.simplificationLevel === 'advanced') {
      chosen = [...basePhrases, ...mediumExtras, ...advancedExtras];
    }

    if (type === 'structure') {
      const structureExtras = [
        ['in the case that', 'if'],
        ['in reference to', 'about'],
        ['with reference to', 'about'],
        ['in addition to', 'besides'],
        ['in other words', 'simply put'],
        ['at such time as', 'when'],
        ['by means of', 'using']
      ];
      if (this.simplificationLevel === 'basic') {
        chosen = [...basePhrases, ...structureExtras];
      } else if (this.simplificationLevel === 'medium') {
        chosen = [...basePhrases, ...mediumExtras, ...structureExtras];
      } else {
        chosen = [...basePhrases, ...mediumExtras, ...advancedExtras, ...structureExtras];
      }
    }

    return chosen.map(([complex, simple]) => ({
      pattern: new RegExp(`\\b${this.escapeRegex(complex)}\\b`, 'gi'),
      replacement: simple
    }));
  }

  moderateSimplify(text) {
    let output = text;

    const rules = [
      { pattern: /\bthus\b/gi, replacement: 'so' },
      { pattern: /\badditionally\b/gi, replacement: 'also' },
      { pattern: /\bnonetheless\b/gi, replacement: 'still' },
      { pattern: /\bspecific to\b/gi, replacement: 'about' },
      { pattern: /\bcapability\b/gi, replacement: 'ability' },
      { pattern: /\bfacility\b/gi, replacement: 'tool' },
      { pattern: /\bprimary\b/gi, replacement: 'main' }
    ];

    rules.forEach(({ pattern, replacement }) => {
      output = output.replace(pattern, (match) => this.matchReplacementCase(match, replacement));
    });

    return output.replace(/\s{2,}/g, ' ').trim();
  }

  aggressiveSimplify(text) {
    let output = text;

    const rules = [
      { pattern: /\bconsequently\b/gi, replacement: 'so' },
      { pattern: /\bnevertheless\b/gi, replacement: 'still' },
      { pattern: /\baforementioned\b/gi, replacement: 'mentioned' },
      { pattern: /\bsubsequently\b/gi, replacement: 'then' },
      { pattern: /\bnotwithstanding\b/gi, replacement: 'despite' },
      { pattern: /\binherently\b/gi, replacement: 'naturally' },
      { pattern: /\binvariably\b/gi, replacement: 'always' },
      { pattern: /\bpredominantly\b/gi, replacement: 'mostly' },
      { pattern: /\bapproximately\b/gi, replacement: 'about' },
      { pattern: /\bconcurrently\b/gi, replacement: 'at the same time' }
    ];

    rules.forEach(({ pattern, replacement }) => {
      output = output.replace(pattern, (match) => this.matchReplacementCase(match, replacement));
    });

    output = output
      .replace(/;\s*/g, '. ')
      .replace(/:\s*/g, ' - ')
      .replace(/,\s*(and|but|so)\s+/gi, (_full, connector) => {
        const simple = this.matchReplacementCase(connector, connector);
        const capped = simple.replace(/^./, (char) => char.toUpperCase());
        return `. ${capped} `;
      })
      .replace(/\s{2,}/g, ' ');

    return output.trim();
  }

  shouldSkipWord(word) {
    const cleaned = (word || '').toLowerCase().replace(/[^a-z0-9\-]+/g, '');
    if (!cleaned || cleaned.length <= 2) return false;
    return this.skipWords.has(cleaned);
  }

  shouldSkipPhrase(phrase) {
    if (!phrase) return false;
    return phrase
      .split(/\s+/)
      .some((token) => this.shouldSkipWord(token));
  }

  ensureReadabilityGain(original, draft) {
    if (!draft) return original;

    const baseline = this.computeReadingEase(original);
    const current = this.computeReadingEase(draft);
    const target = this.readabilityTargets[this.simplificationLevel] || 5;

    if (current >= baseline + target) {
      return draft;
    }

    const improved = this.breakUpLongSentences(draft, true);
    const improvedScore = this.computeReadingEase(improved);

    if (improvedScore > current) {
      return improved;
    }

    return draft;
  }

  breakUpLongSentences(text, aggressive = false) {
    const sentences = (text || '')
      .split(/(?<=[.!?])\s+/)
      .filter(Boolean);

    const processed = sentences.flatMap((sentence) => {
      const trimmed = sentence.trim();
      if (trimmed.length <= (aggressive ? 90 : 120)) {
        return [trimmed];
      }

      const commaChunks = trimmed.split(/,\s+/);
      if (commaChunks.length === 1) {
        return [trimmed];
      }

      return commaChunks.map((chunk, index) => {
        const fragment = chunk.trim();
        if (!fragment) return '';
        const ending = index === commaChunks.length - 1 ? '' : '.';
        return `${fragment}${ending}`.trim();
      }).filter(Boolean);
    });

    return processed.join(' ').replace(/\s{2,}/g, ' ').trim();
  }

  computeReadingEase(text) {
    if (!text) return 0;
    const sentences = Math.max(1, (text.match(/[.!?]+/g) || []).length);
    const words = Math.max(1, (text.match(/\b[A-Za-z0-9'’]+\b/g) || []).length);
    let syllables = 0;

    (text.match(/\b[A-Za-z'’]+\b/g) || []).forEach((word) => {
      syllables += this.countSyllables(word);
    });

    const wordsPerSentence = words / sentences;
    const syllablesPerWord = syllables / words;

    const score = 206.835 - 1.015 * wordsPerSentence - 84.6 * syllablesPerWord;
    return Number.isFinite(score) ? score : 0;
  }

  countSyllables(word) {
    const normalized = (word || '').toLowerCase().replace(/[^a-z]/g, '');
    if (!normalized) return 1;

    if (normalized.length <= 3) return 1;

    const vowelGroups = normalized
      .replace(/(?:[^aeiouy]|ed|es|e$)/g, ' ')
      .match(/[aeiouy]{1,2}/g);
    return Math.max(1, vowelGroups ? vowelGroups.length : 1);
  }

  escapeRegex(string) {
    return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
}

const dumbifier = new TextDumbifier();
