class OptionsManager {
  constructor() {
    this.defaultSettings = {
      simplificationLevel: 'medium',
      simplifyArticles: true,
      simplifyComments: true,
      simplifyUI: false,
      preserveFormatting: true,
      autoEnable: false,
      enableAI: false,
      aiEndpoint: 'http://localhost:11434/api/generate',
      aiModel: 'llama3'
    };
    this.init();
  }

  async init() {
    await this.loadSettings();
    this.setupEventListeners();
    this.updateUI();
  }

  async loadSettings() {
    const result = await chrome.storage.sync.get(this.defaultSettings);
    this.settings = { ...this.defaultSettings, ...result };
  }

  setupEventListeners() {
    const saveBtn = document.getElementById('saveBtn');
    const form = document.querySelector('.container');

    saveBtn.addEventListener('click', () => this.saveSettings());

    form.addEventListener('change', () => {
      this.updateSettingsFromUI();
      this.showUnsavedChanges();
      this.toggleAISettingsVisibility();
    });

    document.addEventListener('keydown', (e) => {
      if (e.ctrlKey && e.key === 's') {
        e.preventDefault();
        this.saveSettings();
      }
    });
  }

  updateUI() {
    const levelRadios = document.querySelectorAll('input[name="level"]');
    levelRadios.forEach(radio => {
      radio.checked = radio.value === this.settings.simplificationLevel;
    });

    Object.keys(this.defaultSettings).forEach(key => {
      if (key === 'simplificationLevel') return;
      
      const element = document.getElementById(key);
      if (!element) return;

      if (element.type === 'checkbox') {
        element.checked = this.settings[key];
      } else if (element.type === 'text') {
        element.value = this.settings[key] || '';
      }
    });

    this.toggleAISettingsVisibility();
  }

  updateSettingsFromUI() {
    const levelRadio = document.querySelector('input[name="level"]:checked');
    if (levelRadio) {
      this.settings.simplificationLevel = levelRadio.value;
    }

    Object.keys(this.defaultSettings).forEach(key => {
      if (key === 'simplificationLevel') return;
      
      const element = document.getElementById(key);
      if (!element) return;

      if (element.type === 'checkbox') {
        this.settings[key] = element.checked;
      } else if (element.type === 'text') {
        this.settings[key] = element.value.trim();
      }
    });
  }

  async saveSettings() {
    this.updateSettingsFromUI();

    const saveBtn = document.getElementById('saveBtn');
    const status = document.getElementById('status');

    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving...';

    if (!this.settings.aiEndpoint) {
      this.settings.aiEndpoint = this.defaultSettings.aiEndpoint;
    }

    try {
      await chrome.storage.sync.set(this.settings);
      
      this.showStatus('Settings saved!', 'success');
      saveBtn.textContent = 'Saved!';
      saveBtn.style.background = '#4285f4';
      
      setTimeout(() => {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Save Settings';
      }, 1000);

      this.notifyContentScripts();
      
    } catch (error) {
      console.error('Error saving settings:', error);
      this.showStatus('Error saving settings', 'error');
      saveBtn.disabled = false;
      saveBtn.textContent = 'Save Settings';
      saveBtn.style.background = '#ea4335';
    }
  }

  toggleAISettingsVisibility() {
    const aiSettings = document.getElementById('aiSettings');
    const enableAICheckbox = document.getElementById('enableAI');
    if (!aiSettings || !enableAICheckbox) return;

    aiSettings.style.display = enableAICheckbox.checked ? 'block' : 'none';
  }

  async notifyContentScripts() {
    try {
      const tabs = await chrome.tabs.query({});
      const updatePromises = tabs.map(tab => {
        if (!tab || typeof tab.id !== 'number' || !tab.url) {
          return Promise.resolve();
        }

        if (tab.url.startsWith('chrome://') || tab.url.startsWith('moz-extension://')) {
          return Promise.resolve();
        }
        
        return chrome.tabs.sendMessage(tab.id, {
          action: 'settingsUpdated',
          settings: this.settings
        }).catch(() => {});
      });
      
      await Promise.all(updatePromises);
    } catch (error) {
      console.log('Could not notify all tabs:', error);
    }
  }

  showUnsavedChanges() {
    const saveBtn = document.getElementById('saveBtn');
    saveBtn.style.background = '#ea4335';
    saveBtn.textContent = 'Save Changes';
  }

  showStatus(message, type = 'success') {
    const status = document.getElementById('status');
    status.textContent = message;
    status.style.color = type === 'success' ? '#34a853' : '#ea4335';
    status.classList.add('show');
    
    setTimeout(() => {
      status.classList.remove('show');
    }, 2000);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  new OptionsManager();
});
