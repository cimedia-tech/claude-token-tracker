import express from 'express';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import os from 'os';
import readline from 'readline';

const app = express();
app.use(cors());

const PORT = 3001;
const CLAUDE_DIR = path.join(os.homedir(), '.claude', 'projects');

// Pricing for Claude 3.5 Sonnet (approx) per million tokens
const COST_INPUT = 3.00;
const COST_OUTPUT = 15.00;
const COST_CACHE_WRITE = 3.75;
const COST_CACHE_READ = 0.30;

function calculateCost(usage) {
    let cost = 0;
    if (!usage) return cost;

    const rawInput = usage.input_tokens || 0;
    const output = usage.output_tokens || 0;
    const cacheWrite = (usage.cache_creation && usage.cache_creation.ephemeral_1h_input_tokens) || 0;
    const cacheRead = usage.cache_read_input_tokens || 0;

    cost += (rawInput / 1_000_000) * COST_INPUT;
    cost += (output / 1_000_000) * COST_OUTPUT;
    cost += (cacheWrite / 1_000_000) * COST_CACHE_WRITE;
    cost += (cacheRead / 1_000_000) * COST_CACHE_READ;

    return cost;
}

async function parseJsonlFile(filePath, projectName) {
    const fileStream = fs.createReadStream(filePath);
    const rl = readline.createInterface({
        input: fileStream,
        crlfDelay: Infinity
    });

    const usageStats = {
        inputTokens: 0,
        outputTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        totalCost: 0,
        project: projectName,
        messagesCount: 0,
        sessions: new Set()
    };

    const dailyUsage = {};

    for await (const line of rl) {
        if (!line.trim()) continue;
        try {
            const parsed = JSON.parse(line);

            // Look for assistant messages with usage stats
            if (parsed.message && parsed.message.role === 'assistant' && parsed.message.usage) {
                const u = parsed.message.usage;
                const ts = new Date(parsed.timestamp);
                const dayStr = ts.toISOString().split('T')[0]; // YYYY-MM-DD

                const iTokens = u.input_tokens || 0;
                const oTokens = u.output_tokens || 0;
                const cwTokens = (u.cache_creation && u.cache_creation.ephemeral_1h_input_tokens) || 0;
                const crTokens = u.cache_read_input_tokens || 0;
                const cost = calculateCost(u);

                // Aggregate Global
                usageStats.inputTokens += iTokens;
                usageStats.outputTokens += oTokens;
                usageStats.cacheWriteTokens += cwTokens;
                usageStats.cacheReadTokens += crTokens;
                usageStats.totalCost += cost;
                usageStats.messagesCount += 1;
                if (parsed.sessionId) {
                    usageStats.sessions.add(parsed.sessionId);
                }

                // Aggregate Daily
                if (!dailyUsage[dayStr]) {
                    dailyUsage[dayStr] = { date: dayStr, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0, msgs: 0 };
                }
                dailyUsage[dayStr].input += iTokens;
                dailyUsage[dayStr].output += oTokens;
                dailyUsage[dayStr].cacheWrite += cwTokens;
                dailyUsage[dayStr].cacheRead += crTokens;
                dailyUsage[dayStr].cost += cost;
                dailyUsage[dayStr].msgs += 1;
            }
        } catch (e) {
            // Ignore lines that aren't valid JSON (rare but possible)
        }
    }

    usageStats.sessionsCount = usageStats.sessions.size;
    delete usageStats.sessions; // clean up for response
    return { usageStats, dailyUsage };
}

app.get('/api/usage', async (req, res) => {
    try {
        const defaultGlobal = {
            inputTokens: 0,
            outputTokens: 0,
            cacheWriteTokens: 0,
            cacheReadTokens: 0,
            totalCost: 0,
            messagesCount: 0,
            sessionsCount: 0
        };

        const responseData = {
            global: { ...defaultGlobal },
            projects: [],
            daily: {} // Map of YYYY-MM-DD -> totals
        };

        if (!fs.existsSync(CLAUDE_DIR)) {
            return res.json(responseData);
        }

        const projects = fs.readdirSync(CLAUDE_DIR, { withFileTypes: true });

        for (const projectDir of projects) {
            if (projectDir.isDirectory()) {
                const projName = projectDir.name;
                const projPath = path.join(CLAUDE_DIR, projName);

                let projStats = {
                    project: projName,
                    ...defaultGlobal
                };

                const files = fs.readdirSync(projPath);
                for (const file of files) {
                    if (file.endsWith('.jsonl')) {
                        const { usageStats, dailyUsage } = await parseJsonlFile(path.join(projPath, file), projName);

                        // Add to proj stats
                        projStats.inputTokens += usageStats.inputTokens;
                        projStats.outputTokens += usageStats.outputTokens;
                        projStats.cacheWriteTokens += usageStats.cacheWriteTokens;
                        projStats.cacheReadTokens += usageStats.cacheReadTokens;
                        projStats.totalCost += usageStats.totalCost;
                        projStats.messagesCount += usageStats.messagesCount;
                        projStats.sessionsCount += usageStats.sessionsCount;

                        // Merge daily
                        for (const [dateStr, dStats] of Object.entries(dailyUsage)) {
                            if (!responseData.daily[dateStr]) {
                                responseData.daily[dateStr] = { date: dateStr, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, cost: 0 };
                            }
                            responseData.daily[dateStr].input += dStats.input;
                            responseData.daily[dateStr].output += dStats.output;
                            responseData.daily[dateStr].cacheWrite += dStats.cacheWrite;
                            responseData.daily[dateStr].cacheRead += dStats.cacheRead;
                            responseData.daily[dateStr].cost += dStats.cost;
                        }
                    }
                }

                // Add to global
                responseData.global.inputTokens += projStats.inputTokens;
                responseData.global.outputTokens += projStats.outputTokens;
                responseData.global.cacheWriteTokens += projStats.cacheWriteTokens;
                responseData.global.cacheReadTokens += projStats.cacheReadTokens;
                responseData.global.totalCost += projStats.totalCost;
                responseData.global.messagesCount += projStats.messagesCount;
                responseData.global.sessionsCount += projStats.sessionsCount;

                if (projStats.messagesCount > 0) {
                    responseData.projects.push(projStats);
                }
            }
        }

        // Sort projects descending by cost
        responseData.projects.sort((a, b) => b.totalCost - a.totalCost);

        // Convert daily map to sorted Array
        responseData.daily = Object.values(responseData.daily).sort((a, b) => a.date.localeCompare(b.date));

        // round final costs to 4 decimals for neatness
        responseData.global.totalCost = Number(responseData.global.totalCost.toFixed(4));
        responseData.projects.forEach(p => p.totalCost = Number(p.totalCost.toFixed(4)));
        responseData.daily.forEach(d => d.cost = Number(d.cost.toFixed(4)));

        res.json(responseData);
    } catch (err) {
        console.error("Error parsing configs:", err);
        res.status(500).json({ error: err.message });
    }
});

app.listen(PORT, () => {
    console.log(`Backend tracking server running on http://localhost:${PORT}`);
});
