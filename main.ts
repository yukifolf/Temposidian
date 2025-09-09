import { App, Modal, Notice, Plugin, PluginSettingTab, Setting } from 'obsidian';

interface TempoSettings {
    jiraInstance: string;
    tempoApiToken: string;
	jiraToken: string;
}

const DEFAULT_SETTINGS: TempoSettings = {
    jiraInstance: '',
    tempoApiToken: '',
	jiraToken: '',
}

export default class TempoPlugin extends Plugin {
    settings: TempoSettings;

    async onload() {
        await this.loadSettings();

        this.addCommand({
            id: 'log-tempo-time',
            name: 'Log Time with Tempo',
            callback: () => {
                new TempoLogTimeModal(this.app, this).open();
            }
        });

        this.addSettingTab(new TempoSettingTab(this.app, this));

        console.log('Tempo plugin loaded.');
    }

    onunload() {
        console.log('Tempo plugin unloaded.');
    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }
}

class TempoLogTimeModal extends Modal {
    plugin: TempoPlugin;
    private issues: { key: string; summary: string }[] = [];

    constructor(app: App, plugin: TempoPlugin) {
        super(app);
        this.plugin = plugin;
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h2', { text: 'Log Time with Tempo' });

        let issueKey = '';
        let timeSpent = '';
        let description = '';
        const today = new Date().toISOString().slice(0, 10);
        let startDate = today;
        // default start time: current time rounded to nearest 5 minutes
        const now = new Date();
        const minutes = now.getMinutes();
        const rounded = Math.round(minutes / 5) * 5;
        now.setMinutes(rounded);
        now.setSeconds(0);
        const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
        let startTime = `${pad(now.getHours())}:${pad(now.getMinutes())}`; // HH:mm

        // Jira issues (loaded async)
        const issueContainer = contentEl.createDiv();
        issueContainer.createEl('h3', { text: 'Select Jira issue' });

        let issueSelect: HTMLSelectElement | null = null;
        const issueSelectWrapper = issueContainer.createDiv();

        // Provide both select and text fallback
        const issueSetting = new Setting(issueContainer)
            .setName('Jira Issue Key')
            .setDesc('Pick from your assigned issues or type a key')
            .addText(text => text
                .setPlaceholder('e.g., PROJ-123')
                .onChange(value => {
                    issueKey = value;
                }));

        const refreshBtn = new Setting(issueContainer)
            .setName('Load Jira tasks')
            .setDesc('Fetch issues assigned to you')
            .addButton(btn => btn
                .setButtonText('Refresh')
                .onClick(async () => {
                    await loadIssues();
                }));

        // Calendar section
        contentEl.createEl('h3', { text: 'Pick date from calendar' });
        const calendarContainer = contentEl.createDiv({ cls: 'tempo-calendar-container' });
        const selectedDateLabel = contentEl.createDiv();
        selectedDateLabel.setText(`Selected date: ${startDate}`);
        this.renderCalendar(calendarContainer, startDate, (picked) => {
            startDate = picked;
            selectedDateLabel.setText(`Selected date: ${startDate}`);
        });

        // Also keep explicit Start Date input for manual override
        new Setting(contentEl)
            .setName('Start Date')
            .addText(text => text
                .setValue(today)
                .onChange(value => {
                    startDate = value;
                    selectedDateLabel.setText(`Selected date: ${startDate}`);
                    // Re-render calendar to current month of chosen date
                    calendarContainer.empty();
                    this.renderCalendar(calendarContainer, startDate, (picked) => {
                        startDate = picked;
                        selectedDateLabel.setText(`Selected date: ${startDate}`);
                    });
                }));

        // Start Time selector (native time input if supported)
        new Setting(contentEl)
            .setName('Start Time')
            .setDesc('Time of day to begin the worklog (local time)')
            .addText(text => {
                // Use native time input where available
                // eslint-disable-next-line @typescript-eslint/ban-ts-comment
                // @ts-ignore - inputEl exists on TextComponent
                text.inputEl.type = 'time';
                // @ts-ignore
                text.inputEl.step = 300; // 5-minute steps
                text.setValue(startTime)
                    .onChange((value) => {
                        startTime = value;
                    });
            });

        new Setting(contentEl)
            .setName('Time Spent')
            .addText(text => text
                .setPlaceholder('e.g., 1h 30m')
                .onChange(value => {
                    timeSpent = value;
                }));

        new Setting(contentEl)
            .setName('Description')
            .addTextArea(text => text
                .setPlaceholder('What did you work on?')
                .onChange(value => {
                    description = value;
                }));

        new Setting(contentEl)
            .addButton(btn => btn
                .setButtonText('Log Time')
                .setCta()
                .onClick(async () => {
                    if (!issueKey || !timeSpent) {
                        new Notice('Please fill in both Jira Issue Key and Time Spent.');
                        return;
                    }

                    if (!this.plugin.settings.jiraInstance || !this.plugin.settings.tempoApiToken) {
                        new Notice('Please configure Jira instance and API token in settings.');
                        return;
                    }
                    
                    const timeSpentInSeconds = this.parseTime(timeSpent);
                    if (timeSpentInSeconds === null) {
                        new Notice('Invalid time format. Use formats like "1h 30m".');
                        return;
                    }

                    const normalizedStartTime = this.normalizeStartTime(startTime);
                    if (!normalizedStartTime) {
                        new Notice('Invalid start time. Use HH:mm, e.g., 09:00.');
                        return;
                    }


                    // If a dropdown selection exists and has a value, prefer it
                    if (issueSelect && issueSelect.value) {
                        issueKey = issueSelect.value;
                    }

                    const worklog = {
                        issueKey: issueKey,
                        timeSpentSeconds: timeSpentInSeconds,
                        startDate: startDate,
                        startTime: normalizedStartTime,
                        description: description,
                        authorAccountId: await this.getJiraAccountId()
                    };
                    
                    if (!worklog.authorAccountId) {
                        new Notice('Could not retrieve Jira account ID. Check API token.');
                        return;
                    }

                    try {
                        const response = await this.logTime(worklog);
                        if (response.ok) {
                            new Notice('Time logged successfully!');
                            this.close();
                        } else {
                            const errorData = await response.json();
                            new Notice(`Error logging time: ${errorData.errors.map((e: any) => e.message).join(', ')}`);
                        }
                    } catch (error) {
                        console.error('Error logging time:', error);
                        new Notice('An error occurred while logging time.');
                    }
                }));

        // Attempt initial load of issues (non-blocking)
        const loadIssues = async () => {
            // Clean previous select if exists
            issueSelectWrapper.empty();
            const loading = issueSelectWrapper.createEl('div', { text: 'Loading issues…' });
            try {
                this.issues = await this.fetchAssignedIssues();
                loading.remove();
                if (this.issues.length === 0) {
                    issueSelectWrapper.createEl('div', { text: 'No assigned issues found.' });
                    return;
                }
                const label = issueSelectWrapper.createEl('label', { text: 'Issues' });
                issueSelect = issueSelectWrapper.createEl('select');
                const placeholder = issueSelect.createEl('option', { text: '— Select issue —' });
                placeholder.value = '';
                for (const it of this.issues) {
                    const opt = issueSelect.createEl('option', { text: `${it.key} — ${it.summary}` });
                    opt.value = it.key;
                }
                issueSelect.addEventListener('change', () => {
                    issueKey = issueSelect!.value;
                });
            } catch (e) {
                loading.setText('Failed to load issues. You can type a key instead.');
                console.error('Failed to load Jira issues', e);
            }
        };
        // Fire and forget
        loadIssues();
    }

    onClose() {
        const { contentEl } = this;
        contentEl.empty();
    }
    
    parseTime(time: string): number | null {
        const regex = /(?:(\d+)h)?\s*(?:(\d+)m)?/;
        const matches = time.match(regex);

        if (!matches) {
            return null;
        }

        const hours = parseInt(matches[1] || '0');
        const minutes = parseInt(matches[2] || '0');

        return (hours * 3600) + (minutes * 60);
    }

    // Validates and normalizes HH:mm into HH:mm:ss for Tempo
    private normalizeStartTime(input: string): string | null {
        if (!input) return null;
        const m = input.match(/^\s*([01]?\d|2[0-3]):([0-5]\d)\s*$/);
        if (!m) return null;
        const hh = m[1].padStart(2, '0');
        const mm = m[2].padStart(2, '0');
        return `${hh}:${mm}:00`;
    }

    // Builds a simple month calendar table and invokes callback when a day is picked
    private renderCalendar(container: HTMLElement, currentISODate: string, onPick: (iso: string) => void) {
        const baseDate = new Date(currentISODate);
        if (isNaN(baseDate.getTime())) {
            // fallback to today
            const today = new Date();
            baseDate.setTime(today.getTime());
        }
        const year = baseDate.getFullYear();
        const month = baseDate.getMonth();

        const firstOfMonth = new Date(year, month, 1);
        const lastOfMonth = new Date(year, month + 1, 0);

        // Monday=0 … Sunday=6 mapping
        const weekday = (d: Date) => (d.getDay() + 6) % 7;
        const daysInMonth = lastOfMonth.getDate();
        const leading = weekday(firstOfMonth); // empty cells before 1st
        const totalCells = Math.ceil((leading + daysInMonth) / 7) * 7;

        const table = container.createEl('table', { cls: 'tempo-calendar' });
        const thead = table.createEl('thead');
        const headRow = thead.createEl('tr');
        const headers = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
        headers.forEach(h => headRow.createEl('th', { text: h }));

        const tbody = table.createEl('tbody');

        // Nav bar
        const nav = container.createEl('div', { cls: 'tempo-calendar-nav' });
        const prevBtn = nav.createEl('button', { text: '← Prev' });
        const monthLabel = nav.createEl('span', { text: `${baseDate.toLocaleString(undefined, { month: 'long' })} ${year}` });
        const nextBtn = nav.createEl('button', { text: 'Next →' });
        const rerender = (y: number, m: number) => {
            container.empty();
            this.renderCalendar(container, new Date(y, m, baseDate.getDate()).toISOString().slice(0,10), onPick);
        };
        prevBtn.addEventListener('click', () => rerender(year, month - 1));
        nextBtn.addEventListener('click', () => rerender(year, month + 1));

        for (let cell = 0; cell < totalCells; cell++) {
            if (cell % 7 === 0) tbody.createEl('tr');
            const row = tbody.lastElementChild as HTMLTableRowElement;
            const dayNum = cell - leading + 1;
            const td = row.createEl('td');
            if (dayNum < 1 || dayNum > daysInMonth) {
                td.addClass('empty');
                td.setText('');
                continue;
            }
            const d = new Date(year, month, dayNum);
            const iso = d.toISOString().slice(0,10);
            const btn = td.createEl('button', { text: String(dayNum) });
            btn.addEventListener('click', () => onPick(iso));

            // highlight today
            const today = new Date();
            if (today.toDateString() === d.toDateString()) {
                btn.addClass('today');
            }
        }

        // Minimal inline styles to keep it readable without relying on external CSS
        const style = container.createEl('style');
        style.textContent = `
            .tempo-calendar { border-collapse: collapse; margin-top: 8px; }
            .tempo-calendar th, .tempo-calendar td { border: 1px solid var(--background-modifier-border); padding: 4px; text-align: center; }
            .tempo-calendar td.empty { background: var(--background-secondary); }
            .tempo-calendar button { width: 100%; padding: 4px 0; background: transparent; border: none; cursor: pointer; }
            .tempo-calendar button.today { outline: 2px solid var(--interactive-accent); border-radius: 4px; }
            .tempo-calendar-nav { display: flex; gap: 8px; align-items: center; margin-top: 8px; }
            .tempo-calendar-nav button { padding: 2px 6px; }
        `;
    }

    // Fetch assigned Jira issues (simple JQL)
    private async fetchAssignedIssues(): Promise<{ key: string; summary: string }[]> {
        const { jiraInstance, tempoApiToken, jiraToken } = this.plugin.settings;
        if (!jiraInstance || !tempoApiToken || !jiraToken) return [];
        const url = `https://${jiraInstance}/rest/api/3/search?jql=`+
            encodeURIComponent('assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC')+
            `&maxResults=50&fields=summary,key`;
        const resp = await fetch(url, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${jiraToken}`,
                'Accept': 'application/json'
            }
        });
        if (!resp.ok) {
            throw new Error(`Jira search failed: ${resp.status}`);
        }
        const data = await resp.json();
        const issues = (data.issues || []) as any[];
        return issues.map(it => ({ key: it.key, summary: it.fields?.summary ?? '' }));
    }
    async getJiraAccountId(): Promise<string | null> {
        const { jiraInstance, tempoApiToken } = this.plugin.settings;
        const url = `https://${jiraInstance}/rest/api/3/myself`;
    
        try {
            const response = await fetch(url, {
                method: 'GET',
                headers: {
                    'Authorization': `Bearer ${tempoApiToken}`,
                    'Accept': 'application/json'
                }
            });
    
            if (!response.ok) {
                console.error('Failed to fetch Jira user');
                return null;
            }
    
            const data = await response.json();
            return data.accountId;
        } catch (error) {
            console.error('Error fetching Jira user:', error);
            return null;
        }
    }

    async logTime(worklog: any): Promise<Response> {
        const { jiraInstance, tempoApiToken } = this.plugin.settings;
        const url = `https://${jiraInstance}/rest/tempo-timesheets/4/worklogs`;

        return fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${tempoApiToken}`
            },
            body: JSON.stringify(worklog)
        });
    }
}

class TempoSettingTab extends PluginSettingTab {
    plugin: TempoPlugin;

    constructor(app: App, plugin: TempoPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    display(): void {
        const { containerEl } = this;

        containerEl.empty();

        containerEl.createEl('h2', { text: 'Tempo Plugin Settings' });

        new Setting(containerEl)
            .setName('Jira Instance URL')
            .setDesc('Your company\'s Jira domain (e.g., yourcompany.atlassian.net)')
            .addText(text => text
                .setPlaceholder('yourcompany.atlassian.net')
                .setValue(this.plugin.settings.jiraInstance)
                .onChange(async (value) => {
                    this.plugin.settings.jiraInstance = value;
                    await this.plugin.saveSettings();
                }));

        new Setting(containerEl)
            .setName('Tempo API Token')
            .setDesc('Your personal Tempo API token.')
            .addText(text => text
                .setPlaceholder('Enter your API token')
                .setValue(this.plugin.settings.tempoApiToken)
                .onChange(async (value) => {
                    this.plugin.settings.tempoApiToken = value;
                    await this.plugin.saveSettings();
                }));

		new Setting(containerEl)
			.setName('Jira Token')
			.setDesc('Your personal Jira API token.')
			.addText(text => text
				.setPlaceholder('Enter your Jira token')
				.setValue(this.plugin.settings.jiraToken)
				.onChange(async (value) => {
					this.plugin.settings.jiraToken = value;
					await this.plugin.saveSettings();
				}));
    }
}
