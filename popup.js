class PopupController {
  constructor() {
    this.restricted = false;
    this.aiEnabled = false;
    this.summary = null;
    this.isFetchingSummary = false;
    this.summaryContentEl = null;
    this.summaryButtonEl = null;
    this.summaryStatusEl = null;
    this.init();
  }

  async init() {
    await this.loadSettings();
    await this.syncWithActiveTab();
    this.cacheElements();
    this.setupEventListeners();
    this.updateUI();
  }

  async loadSettings() {
    const result = await chrome.storage.sync.get(['dumbifyEnabled', 'simplificationLevel', 'enableAI']);
    this.isEnabled = result.dumbifyEnabled || false;
    this.level = result.simplificationLevel || 'medium';
    this.aiEnabled = result.enableAI || false;
  }

  async syncWithActiveTab() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || typeof tab.id !== 'number') {
        return;
      }

      const response = await chrome.tabs.sendMessage(tab.id, { action: 'getStatus' });
      if (response) {
        this.isEnabled = response.enabled;
        this.level = response.level || this.level;
        if (response.settings) {
          this.aiEnabled = Boolean(response.settings.enableAI);
        }
      }
    } catch (error) {
      this.restricted = true;
      this.isEnabled = false;
      console.warn('Dumbify: popup cannot reach content script on this page.', error);
    }
  }

  cacheElements() {
    this.summaryContentEl = document.getElementById('summaryContent');
    this.summaryButtonEl = document.getElementById('summaryButton');
    this.summaryStatusEl = document.getElementById('summaryStatus');
  }

  setupEventListeners() {
    const toggleSwitch = document.getElementById('toggleSwitch');
    const levelButtons = document.querySelectorAll('.level-btn');
    const optionsLink = document.getElementById('optionsLink');

    toggleSwitch.addEventListener('change', () => this.handleToggle());
    
    levelButtons.forEach(btn => {
      btn.addEventListener('click', () => this.handleLevelChange(btn.dataset.level));
    });

    optionsLink.addEventListener('click', (e) => {
      e.preventDefault();
      chrome.runtime.openOptionsPage();
    });

    if (this.summaryButtonEl) {
      this.summaryButtonEl.addEventListener('click', () => this.handleSummary());
    }
  }

  async handleToggle() {
    const toggleSwitch = document.getElementById('toggleSwitch');
    if (this.restricted) {
      toggleSwitch.checked = this.isEnabled;
      this.updateStatus('Unavailable on this page');
      return;
    }

    const desiredState = toggleSwitch.checked;

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || typeof tab.id !== 'number') {
        throw new Error('No active tab available');
      }

      await chrome.tabs.sendMessage(tab.id, { action: 'toggle' });
      this.isEnabled = desiredState;
      await chrome.storage.sync.set({ dumbifyEnabled: this.isEnabled });
      this.aiEnabled = (await chrome.storage.sync.get(['enableAI'])).enableAI || false;
      this.updateStatus();
    } catch (error) {
      console.error('Error sending toggle message:', error);
      toggleSwitch.checked = !desiredState;
      this.isEnabled = toggleSwitch.checked;
      this.updateStatus('Unavailable on this page');
    }
  }

  async handleLevelChange(newLevel) {
    if (this.restricted) {
      this.updateStatus('Unavailable on this page');
      return;
    }

    if (newLevel === this.level) return;
    
    this.level = newLevel;
    await chrome.storage.sync.set({ simplificationLevel: newLevel });
    
    document.querySelectorAll('.level-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.level === newLevel);
    });

    if (this.isEnabled) {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab && typeof tab.id === 'number') {
          await chrome.tabs.sendMessage(tab.id, { action: 'setLevel', level: newLevel });
        }
      } catch (error) {
        console.error('Error sending level change:', error);
        this.updateStatus('Unavailable on this page');
      }
    }

    this.updateStatus();
  }

  updateUI() {
    const toggleSwitch = document.getElementById('toggleSwitch');
    toggleSwitch.checked = this.isEnabled;
    toggleSwitch.disabled = this.restricted;
    
    document.querySelectorAll('.level-btn').forEach(btn => {
      const isActive = btn.dataset.level === this.level;
      btn.classList.toggle('active', isActive);
      btn.disabled = this.restricted;
    });

    this.updateStatus();
    this.updateSummaryUI();
  }

  updateStatus(message) {
    const stats = document.getElementById('stats');
    if (message) {
      stats.textContent = message;
      stats.classList.remove('active');
      return;
    }

    if (this.restricted) {
      stats.textContent = 'Unavailable on this page';
      stats.classList.remove('active');
      return;
    }

    if (this.isEnabled) {
      const aiSuffix = this.aiEnabled ? ' + AI' : '';
      stats.textContent = `Active - ${this.level} level${aiSuffix}`;
      stats.classList.add('active');
    } else {
      stats.textContent = 'Ready to simplify';
      stats.classList.remove('active');
    }
  }

  updateSummaryUI(message) {
    if (!this.summaryContentEl || !this.summaryButtonEl) return;

    if (message) {
      this.summaryContentEl.textContent = message;
    } else if (this.summary && this.summary.text) {
      this.summaryContentEl.innerHTML = this.formatSummaryHtml(this.summary.text);
    } else {
      this.summaryContentEl.textContent = 'Tap below to get the gist.';
    }

    if (this.summaryStatusEl) {
      if (this.summary && this.summary.source) {
        this.summaryStatusEl.textContent = this.summary.source === 'ai' ? 'AI assist' : 'Quick skim';
      } else {
        this.summaryStatusEl.textContent = '';
      }
    }

    this.summaryButtonEl.disabled = this.restricted || this.isFetchingSummary;
    if (this.isFetchingSummary) {
      this.summaryButtonEl.textContent = 'Summarizing…';
    } else {
      this.summaryButtonEl.textContent = this.summary ? 'Refresh Summary' : 'Summarize Page';
    }
  }

  async handleSummary(forceRefresh = false) {
    if (this.restricted) {
      this.updateSummaryUI('Summaries are blocked on this page.');
      return;
    }

    this.isFetchingSummary = true;
    this.updateSummaryUI();

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || typeof tab.id !== 'number') {
        throw new Error('No active tab available');
      }

      const response = await chrome.tabs.sendMessage(tab.id, {
        action: 'summarizePage',
        forceRefresh
      });

      if (!response || !response.success || !response.summary) {
        throw new Error(response?.error || 'No summary returned');
      }

      this.summary = response.summary;
      this.updateSummaryUI();
    } catch (error) {
      console.error('Dumbify: summary request failed', error);
      this.summary = null;
      this.updateSummaryUI('Could not summarize this page.');
    } finally {
      this.isFetchingSummary = false;
      this.updateSummaryUI();
    }
  }

  formatSummaryHtml(text) {
    const escaped = this.escapeHtml(text);
    const lines = escaped.split(/\n+/).map(line => line.trim()).filter(Boolean);

    const bulletLines = lines.filter(line => /^[-•]/.test(line));

    if (bulletLines.length >= Math.max(2, Math.floor(lines.length / 2))) {
      const items = lines
        .map(line => line.replace(/^[-•]\s*/, ''))
        .filter(Boolean)
        .map(line => `<li>${line}</li>`)
        .join('');
      return `<ul>${items}</ul>`;
    }

    return `<p>${escaped}</p>`;
  }

  escapeHtml(text) {
    return (text || '').replace(/[&<>"']/g, (char) => {
      const map = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      };
      return map[char] || char;
    });
  }
}

document.addEventListener('DOMContentLoaded', () => {
  new PopupController();
});
