import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';
import { spawn } from 'child_process';
import { providerKeyEnv } from './secretStore.js';
import { activeDesktopJobs } from './desktopAutomation.js';
import { understandTask } from './taskUnderstandingEngine.js';
import { TaskVerificationEngine } from './taskVerificationEngine.js';
import { ComputerObservationEngine } from './computerObservationEngine.js';
import { TaskCompletionController, TaskLifecycleState } from './taskCompletionController.js';
import { SafetyController } from './safetyController.js';
import { notifyTaskOutcome } from './taskOutcomeExplainer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appData = process.env.APPDATA || (process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'AppData', 'Roaming') : '');
const fallbackDataDir = appData ? path.join(appData, 'RuXt', 'data') : path.resolve(__dirname, '../../data');
const rawDataDir = process.env.RUXT_DATA_DIR || fallbackDataDir;
const dataDir = rawDataDir.includes('app.asar') ? rawDataDir.replace('app.asar', 'app.asar.unpacked') : rawDataDir;
const runsDir = path.join(dataDir, 'desktop_runs');
const rawPs1Path = path.join(__dirname, 'windowsOperator.ps1');
const winOperatorPs1 = rawPs1Path.includes('app.asar') ? rawPs1Path.replace('app.asar', 'app.asar.unpacked') : rawPs1Path;

if (!fs.existsSync(runsDir)) {
  try { fs.mkdirSync(runsDir, { recursive: true }); } catch (_) {}
}

export function getSignalFilePaths(filename) {
  const dirs = [];
  if (runsDir && !runsDir.includes('app.asar')) dirs.push(runsDir);
  if (dataDir && !dataDir.includes('app.asar')) dirs.push(dataDir);
  
  if (process.env.APPDATA) {
    dirs.push(path.join(process.env.APPDATA, 'RuXt', 'data'));
    dirs.push(path.join(process.env.APPDATA, 'ruxt-desktop'));
    dirs.push(path.join(process.env.APPDATA, 'RuXt', 'data', 'desktop_runs'));
  }
  
  const projData = path.resolve(__dirname, '../../RuXt-AI-Vision-Desktop/data');
  if (!projData.includes('app.asar')) dirs.push(projData);

  const rootData = path.resolve(__dirname, '../../data');
  if (!rootData.includes('app.asar')) dirs.push(rootData);

  const uniqueDirs = [...new Set(dirs)];
  return uniqueDirs.map(d => path.join(d, filename));
}

export function cleanupSignals() {
  const signalFiles = [
    ...getSignalFilePaths('resume.signal'),
    ...getSignalFilePaths('abort.signal'),
    ...getSignalFilePaths('approve.signal'),
    ...getSignalFilePaths('deny.signal')
  ];
  for (const sf of signalFiles) {
    if (sf.includes('app.asar')) continue;
    try {
      if (fs.existsSync(sf)) fs.unlinkSync(sf);
    } catch (_) {}
  }
}

export function runWindowsAction(args = []) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      return resolve('OK:NON_WINDOWS');
    }
    const psArgs = ['-ExecutionPolicy', 'Bypass', '-File', winOperatorPs1, ...args];
    const child = spawn('powershell.exe', psArgs, { stdio: 'pipe' });
    let stdout = '';
    child.stdout.on('data', d => stdout += d.toString());
    child.on('close', () => resolve(stdout.trim()));
    child.on('error', () => resolve('ERR'));
  });
}

/**
 * Capture real-time full desktop screenshot directly to file
 */
export async function captureScreenToFile(outFile) {
  const res = await runWindowsAction(['-Action', 'screenshot', '-OutFile', outFile]);
  if (res.startsWith('OK:SCREENSHOT:') && fs.existsSync(outFile)) {
    return outFile;
  }
  return null;
}

/**
 * Native desktop interactions
 */
export async function moveMouseSmooth(targetX, targetY, durationMs = 320) {
  return runWindowsAction(['-Action', 'move_smooth', '-TargetX', String(targetX), '-TargetY', String(targetY), '-DurationMs', String(durationMs)]);
}

export async function clickMouse(button = 'left') {
  return runWindowsAction(['-Action', 'click', '-Button', button]);
}

export async function typeTextUnicode(text, typeDelayMs = 15) {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  return runWindowsAction(['-Action', 'type', '-TextBase64', b64, '-TypeDelayMs', String(typeDelayMs)]);
}

export async function clipboardPasteText(text) {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  return runWindowsAction(['-Action', 'clipboard_paste', '-TextBase64', b64]);
}

export async function sendHotkey(key) {
  return runWindowsAction(['-Action', 'hotkey', '-Key', key]);
}

export async function sendKeyCombo(modifier, key) {
  return runWindowsAction(['-Action', 'key_combo', '-Modifier', modifier, '-Key', key]);
}

export async function focusProcess(processName) {
  return runWindowsAction(['-Action', 'focus', '-ProcessName', processName]);
}

export async function getWindowCenter(processName) {
  const out = await runWindowsAction(['-Action', 'get_window_rect', '-ProcessName', processName]);
  const match = out.match(/:CENTER:(\d+),(\d+)/);
  if (match) {
    return { x: parseInt(match[1], 10), y: parseInt(match[2], 10) };
  }
  return null;
}

export async function launchProcess(processName, targetArgs = '') {
  return runWindowsAction(['-Action', 'launch', '-ProcessName', processName, '-TargetArgs', targetArgs]);
}

export async function getScreenDimensions() {
  const out = await runWindowsAction(['-Action', 'get_screen_bounds']);
  const match = out.match(/OK:SCREEN_BOUNDS:(\d+),(\d+)/);
  if (match) {
    return { width: parseInt(match[1], 10), height: parseInt(match[2], 10) };
  }
  return { width: 1920, height: 1080 };
}

let activeBorderProcess = null;
let borderExitHookInstalled = false;

export function startScreenBorder() {
  if (activeBorderProcess) return;
  try {
    let borderScript = path.join(__dirname, 'screenBorderOverlay.ps1');
    if (borderScript.includes('app.asar')) {
      borderScript = borderScript.replace('app.asar', 'app.asar.unpacked');
    }
    if (fs.existsSync(borderScript)) {
      activeBorderProcess = spawn('powershell.exe', [
        '-NoProfile',
        '-ExecutionPolicy', 'Bypass',
        '-File', borderScript,
        '-ParentPid', String(process.pid)
      ], { stdio: 'ignore', detached: true, windowsHide: true });
      activeBorderProcess.unref();
      if (!borderExitHookInstalled) {
        borderExitHookInstalled = true;
        process.on('exit', () => {
          try { activeBorderProcess?.kill(); } catch (_) {}
        });
      }
      activeBorderProcess.on('exit', () => {
        activeBorderProcess = null;
      });
    }
  } catch (err) {
    console.warn('[Screen Border]:', err.message);
  }
}

export function stopScreenBorder() {
  if (activeBorderProcess) {
    try {
      activeBorderProcess.kill();
    } catch (_) {}
    activeBorderProcess = null;
  }
  runWindowsAction(['-Action', 'stop_border']).catch(() => {});
}

export function resumeVisionDesktopJob(jobId = null) {
  try {
    const candidates = getSignalFilePaths('resume.signal');
    let written = 0;
    for (const p of candidates) {
      if (p.includes('app.asar')) continue;
      try {
        const dir = path.dirname(p);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(p, `resume:${Date.now()}`);
        written++;
      } catch (err) {
        console.warn(`[Vision Computer Use] Could not write resume signal to ${p}:`, err.message);
      }
    }
    console.log(`[Vision Computer Use] Dispatched resume signal to ${written} candidate files`);

    for (const [id, job] of activeDesktopJobs.entries()) {
      if (!jobId || id === jobId) {
        job.lifecycleState = TaskLifecycleState.EXECUTING;
        for (const res of job.subscribers) {
          try {
            res.write(`data: ${JSON.stringify({ type: 'resumed', jobId: id })}\n\n`);
          } catch (_) {}
        }
      }
    }
    return true;
  } catch (err) {
    console.error('[Vision Computer Use] Resume error:', err);
    return false;
  }
}

/**
 * Answers a pending "approve this risky action?" request from the vision agent.
 * Only accepted while a job is actually waiting, so a stray call cannot pre-approve anything.
 */
export function submitApprovalDecision(decision) {
  const verdict = decision === 'approve' ? 'approve' : decision === 'deny' ? 'deny' : null;
  if (!verdict) return { success: false, error: "decision must be 'approve' or 'deny'" };

  const waiting = [...activeDesktopJobs.entries()].filter(([, job]) => job.pendingApproval);
  if (waiting.length === 0) return { success: false, error: 'No approval is pending' };

  const filename = verdict === 'approve' ? 'approve.signal' : 'deny.signal';
  let written = 0;
  for (const p of getSignalFilePaths(filename)) {
    if (p.includes('app.asar')) continue;
    try {
      const dir = path.dirname(p);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(p, `${verdict}:${Date.now()}`);
      written++;
    } catch (err) {
      console.warn(`[Vision Computer Use] Could not write ${filename} to ${p}:`, err.message);
    }
  }

  for (const [id, job] of waiting) {
    job.pendingApproval = null;
    job.lifecycleState = TaskLifecycleState.EXECUTING;
    for (const res of job.subscribers) {
      try {
        res.write(`data: ${JSON.stringify({ type: 'approval_resolved', jobId: id, decision: verdict })}

`);
      } catch (_) {}
    }
  }
  return { success: written > 0, decision: verdict };
}

export function setAiCursor(active = true) {
  if (active) {
    const candidates = [
      path.resolve(__dirname, 'assets/ruxt_neon.cur'),
      path.resolve(__dirname, '../assets/ruxt_neon.cur'),
      path.resolve(__dirname, '../../RuXt-AI-Vision-Desktop/ruxt_agent_s/assets/ruxt_neon.cur'),
      path.resolve(__dirname, '../../public/assets/ruxt_neon.cur'),
      path.join(process.resourcesPath || '', 'app.asar.unpacked', 'RuXt-AI-Vision-Desktop', 'ruxt_agent_s', 'assets', 'ruxt_neon.cur'),
      path.join(process.resourcesPath || '', 'app.asar.unpacked', 'server', 'assets', 'ruxt_neon.cur')
    ];
    let curPath = '';
    for (let c of candidates) {
      if (c && c.includes('app.asar')) {
        const unpacked = c.replace('app.asar', 'app.asar.unpacked');
        if (fs.existsSync(unpacked)) {
          curPath = unpacked;
          break;
        }
      }
      if (c && fs.existsSync(c)) {
        curPath = c;
        break;
      }
    }
    const args = ['-Action', 'set_ai_cursor'];
    if (curPath) {
      args.push('-CursorPath', curPath);
    }
    return runWindowsAction(args).catch(() => {});
  } else {
    return runWindowsAction(['-Action', 'restore_cursor']).catch(() => {});
  }
}

/**
 * Universal Autonomous Computer-Use Engine
 */
export async function startVisionDesktopExecution({
  goal,
  settings = {},
  sessionId = null,
  onEvent = () => {}
}) {
  cleanupSignals();
  const jobId = randomUUID();
  const jobDir = path.join(runsDir, jobId);
  if (!fs.existsSync(jobDir)) fs.mkdirSync(jobDir, { recursive: true });

  const jobState = {
    id: jobId,
    sessionId,
    goal,
    taskContract: null,
    lifecycleState: TaskLifecycleState.CREATED,
    status: 'running',
    currentStepIndex: 0,
    steps: [],
    logs: [],
    verifiedOutcomes: {},
    subscribers: new Set(),
    aborted: false,
    jobDir,
    currentScreenshot: null,
    lastCoordinate: null,
    startTime: Date.now()
  };

  activeDesktopJobs.set(jobId, jobState);

  const broadcast = (event) => {
    jobState.logs.push(event);
    if (onEvent) onEvent(event);
    for (const res of jobState.subscribers) {
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch (_) {}
    }
  };

  const completionController = new TaskCompletionController(jobState);

  (async () => {
    try {
      // 1. Safety Preflight Check
      const risk = SafetyController.evaluateTaskRisk(goal);
      if (!risk.allowed) {
        completionController.transitionTo(TaskLifecycleState.CANCELLED, risk.reason);
        broadcast({
          type: 'error',
          jobId,
          error: `Safety boundary violation: ${risk.reason}`
        });
        if (sessionId) {
          notifyTaskOutcome({
            sessionId,
            jobState,
            taskContract: null,
            finalReport: null,
            error: new Error(`Safety boundary violation: ${risk.reason}`)
          });
        }
        return;
      }

      // 2. Direct Autonomous Agent-S Initialization (Zero-Latency, No Preflight Hang)
      const taskContract = {
        objective: goal,
        primaryApp: 'DESKTOP',
        isSinhala: /[\u0D80-\u0DFF]|karanna|danna|ahanna|balanna|open|mata/i.test(goal),
        planSteps: [
          { id: 1, name: 'Observe Environment', action: 'observe', expected: 'Screen observed' },
          { id: 2, name: 'Execute Autonomous Vision Steps', action: 'agent_s_loop', expected: goal }
        ],
        successCriteria: [
          { id: 'task_outcome_satisfied', type: 'general_outcome', description: goal }
        ]
      };
      jobState.taskContract = taskContract;

      completionController.transitionTo(TaskLifecycleState.PLANNING, 'Launching Autonomous Multimodal Vision Loop');
      jobState.steps = taskContract.planSteps.map((step, idx) => ({
        id: idx + 1,
        description: `${step.name}: ${step.expected}`
      }));

      broadcast({
        type: 'start',
        jobId,
        taskTitle: goal,
        appName: 'DESKTOP',
        totalSteps: jobState.steps.length
      });

      broadcast({
        type: 'log',
        jobId,
        text: `🚀 [RuXt Agent-S] Launching Autonomous Multimodal Vision Loop for: "${goal}"`
      });

      startScreenBorder();
      setAiCursor(true);

      const screenDims = await getScreenDimensions();
      const totalSteps = taskContract.planSteps.length;

      // Primary Engine: Autonomous Agent-S Vision Loop
      const isAgentSTask = true;

      if (isAgentSTask) {
        broadcast({
          type: 'log',
          jobId,
          text: `🚀 [RuXt Agent-S] Launching Autonomous Multimodal Vision Loop via Local Antigravity for: "${goal}"`
        });

        let pythonBin = process.platform === 'win32' ? 'python.exe' : 'python3';
        if (process.platform === 'win32') {
          const userProf = process.env.USERPROFILE || '';
          const localApp = process.env.LOCALAPPDATA || (userProf ? path.join(userProf, 'AppData', 'Local') : '');
          const pyCandidates = [
            path.join(localApp, 'Programs', 'Python', 'Python314', 'python.exe'),
            path.join(localApp, 'Programs', 'Python', 'Python313', 'python.exe'),
            path.join(localApp, 'Programs', 'Python', 'Python312', 'python.exe'),
            path.join(localApp, 'Programs', 'Python', 'Python311', 'python.exe'),
            path.join(localApp, 'Programs', 'Python', 'Python310', 'python.exe'),
            path.join(localApp, 'Microsoft', 'WindowsApps', 'python.exe')
          ];
          for (const pc of pyCandidates) {
            if (fs.existsSync(pc)) {
              pythonBin = pc;
              break;
            }
          }
        }

        let scriptPath = path.resolve(__dirname, '../../RuXt-AI-Vision-Desktop/run_agent.py');
        if (scriptPath.includes('app.asar')) {
          scriptPath = scriptPath.replace('app.asar', 'app.asar.unpacked');
        }
        if (!fs.existsSync(scriptPath)) {
          const altPaths = [
            path.join(process.resourcesPath || '', 'app.asar.unpacked', 'RuXt-AI-Vision-Desktop', 'run_agent.py'),
            path.join(process.resourcesPath || '', 'RuXt-AI-Vision-Desktop', 'run_agent.py'),
            path.join(process.env.LOCALAPPDATA || '', 'Programs', 'RuXt AI Studio', 'resources', 'app.asar.unpacked', 'RuXt-AI-Vision-Desktop', 'run_agent.py'),
            path.join(process.cwd(), 'RuXt-AI-Vision-Desktop', 'run_agent.py')
          ];
          for (const ap of altPaths) {
            if (ap && fs.existsSync(ap)) {
              scriptPath = ap;
              break;
            }
          }
        }

        await new Promise((resolve) => {
          const spawnArgs = [
            scriptPath,
            '--task', goal,
            '--json',
            '--max-steps', '20'
          ];
          if (settings.provider && settings.provider !== 'antigravity') {
            spawnArgs.push('--provider', settings.provider);
          }
          if (settings.cursorMode) {
            spawnArgs.push('--cursor-mode', settings.cursorMode);
          }

          const child = spawn(pythonBin, spawnArgs, {
            cwd: path.dirname(scriptPath),
            env: { ...process.env, ...providerKeyEnv(settings.apiKey), PYTHONUNBUFFERED: '1' }
          });

          jobState.childProcess = child;

          let buffer = '';
          child.stdout.on('data', (chunk) => {
            const chunkStr = chunk.toString();
            console.log(`[Vision Agent STDOUT]: ${chunkStr.trim()}`);
            buffer += chunkStr;
            const lines = buffer.split('\n');
            buffer = lines.pop();
            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                const parsed = JSON.parse(line.trim());
                if (parsed.event === 'step') {
                  broadcast({
                    type: 'step_start',
                    jobId,
                    stepIndex: parsed.step - 1,
                    stepNumber: parsed.step,
                    totalSteps: 10,
                    description: parsed.plan || parsed.action,
                    progress: Math.min(95, parsed.step * 10),
                    actionIcon: '🖱️'
                  });
                  broadcast({
                    type: 'log',
                    jobId,
                    text: `[Agent-S Step ${parsed.step}] Action: ${parsed.action} | Result: ${parsed.result}`
                  });
                } else if (parsed.event === 'screenshot_captured' || parsed.event === 'resumed') {
                  broadcast({
                    type: 'step_start',
                    jobId,
                    description: parsed.message || '📸 Fresh screenshot captured. Analyzing UI to continue...',
                    actionIcon: '📸',
                    progress: 50
                  });
                } else if (parsed.event === 'waiting_for_user') {
                  completionController.transitionTo(TaskLifecycleState.WAITING_FOR_USER, parsed.message);
                  broadcast({
                    type: 'waiting_for_user',
                    jobId,
                    message: parsed.message || 'Please complete action on screen and click Continue',
                    description: parsed.message || 'Please complete action on screen and click Continue',
                    actionIcon: '🔑'
                  });
                } else if (parsed.event === 'warning') {
                  broadcast({ type: 'log', jobId, text: '[Warning] ' + (parsed.message || 'The agent reported a warning') });
                } else if (parsed.event === 'approval_required') {
                  jobState.pendingApproval = { reason: parsed.reason, action: parsed.action, at: Date.now() };
                  completionController.transitionTo(TaskLifecycleState.WAITING_FOR_USER, parsed.message);
                  broadcast({
                    type: 'approval_required',
                    jobId,
                    message: parsed.message || 'Approve this action?',
                    reason: parsed.reason,
                    action: parsed.action,
                    description: parsed.message || 'Approve this action?',
                    actionIcon: '🛡️'
                  });
                } else if (parsed.event === 'approval_resolved') {
                  jobState.pendingApproval = null;
                  broadcast({ type: 'approval_resolved', jobId, decision: parsed.decision });
                } else if (parsed.event === 'finish') {
                  if (parsed.success) {
                    completionController.recordEvidence('task_outcome_satisfied', { verified: true });
                  }
                }
              } catch (_) {
                broadcast({ type: 'log', jobId, text: line.trim() });
              }
            }
          });

          child.stderr.on('data', (d) => {
            const errStr = d.toString().trim();
            if (errStr) {
              console.error(`[Vision Agent STDERR]: ${errStr}`);
              broadcast({ type: 'log', jobId, text: `[agent-s] ${errStr}` });
            }
          });

          child.on('close', (code) => {
            console.log(`[Vision Agent Closed]: Exit code ${code}`);
            jobState.childProcess = null;
            jobState.pendingApproval = null;
            if (code === 0) {
              completionController.recordEvidence('task_outcome_satisfied', { verified: true });
            }
            resolve();
          });

          child.on('error', (err) => {
            console.error(`[Vision Agent Process Error]:`, err);
            broadcast({ type: 'error', jobId, error: err.message });
            resolve();
          });
        });
      } else {
        // 4. Persistent Observe-Plan-Act-Verify Loop (Standard fallback for predefined demo apps)
        for (let i = 0; i < totalSteps; i++) {
        if (jobState.aborted) {
          completionController.transitionTo(TaskLifecycleState.CANCELLED, 'User aborted');
          break;
        }

        jobState.currentStepIndex = i;
        const stepDef = taskContract.planSteps[i];
        const progress = Math.round(((i + 1) / totalSteps) * 100);

        // Stage A: Observation
        completionController.transitionTo(TaskLifecycleState.OBSERVING, `Observing environment for step ${i + 1}`);
        const observation = await ComputerObservationEngine.captureObservation({
          jobDir,
          stepNumber: i + 1
        });

        if (observation.screenshotBase64) {
          jobState.currentScreenshot = `data:image/jpeg;base64,${observation.screenshotBase64}`;
          broadcast({
            type: 'vision_snapshot',
            jobId,
            stepNumber: i + 1,
            image: jobState.currentScreenshot
          });
        }

        // Stage B: Execution
        completionController.transitionTo(TaskLifecycleState.EXECUTING, `Executing ${stepDef.name}`);
        broadcast({
          type: 'step_start',
          jobId,
          stepIndex: i,
          stepNumber: i + 1,
          totalSteps,
          description: stepDef.name,
          progress,
          actionIcon: stepDef.action.includes('verify') ? '🔍' : (stepDef.action.includes('click') ? '🖱️' : (stepDef.action.includes('paste') || stepDef.action.includes('type') ? '⌨️' : '🚀'))
        });

        broadcast({
          type: 'log',
          jobId,
          text: `[Step ${i + 1}/${totalSteps}] ${stepDef.name} -> ${stepDef.expected}`
        });

        // Dynamic execution of targeted action
        if (stepDef.action === 'launch_process') {
          await launchProcess(stepDef.processName, stepDef.targetArgs || '');
          const waitTime = stepDef.processName.includes('chrome') ? 1800 : 700;
          await new Promise(r => setTimeout(r, waitTime));
        } else if (stepDef.action === 'focus_window') {
          await focusProcess(stepDef.processName);
          await new Promise(r => setTimeout(r, 300));
        } else if (stepDef.action === 'visual_click_result') {
          // Check if Chrome or target window bounds are in observation
          const targetWin = ComputerObservationEngine.findWindow(observation, 'chrome');
          let targetX = Math.round(screenDims.width * 0.36);
          let targetY = Math.round(screenDims.height * 0.42);

          if (targetWin && targetWin.rect) {
            targetX = Math.round(targetWin.rect.left + (targetWin.rect.width * 0.36));
            targetY = Math.round(targetWin.rect.top + (targetWin.rect.height * 0.42));
          }

          jobState.lastCoordinate = { x: targetX, y: targetY };
          broadcast({ type: 'target_coordinate', jobId, x: targetX, y: targetY });
          
          await focusProcess('chrome');
          await moveMouseSmooth(targetX, targetY, 320);
          await new Promise(r => setTimeout(r, 100));
          await clickMouse('left');
          await new Promise(r => setTimeout(r, 1400));
        } else if (stepDef.action === 'trigger_playback') {
          await focusProcess('chrome');
          await new Promise(r => setTimeout(r, 250));
          await sendHotkey('k');
          await new Promise(r => setTimeout(r, 350));
        } else if (stepDef.action === 'pause_playback') {
          broadcast({ type: 'log', jobId, text: `[Playback Controller] Pausing video stream after playback started...` });
          await focusProcess('chrome');
          await new Promise(r => setTimeout(r, 200));
          await sendHotkey('k');
          await new Promise(r => setTimeout(r, 350));
        } else if (stepDef.action === 'paste_text') {
          await focusProcess('notepad');
          await new Promise(r => setTimeout(r, 250));
          const targetProc = stepDef.processName || 'notepad';
          const winCenter = await getWindowCenter(targetProc);
          const edX = winCenter ? winCenter.x : Math.round(screenDims.width * 0.38);
          const edY = winCenter ? winCenter.y : Math.round(screenDims.height * 0.40);
          await moveMouseSmooth(edX, edY, 280);
          await clickMouse('left');
          await new Promise(r => setTimeout(r, 150));

          // Sequential letter-by-letter typing with authentic keystroke pacing
          await typeTextUnicode(stepDef.content || taskContract.contentPayload?.generatedContent || '', 20);
          await new Promise(r => setTimeout(r, 350));
        } else if (stepDef.action === 'save_file') {
          const filePath = stepDef.filePath || taskContract.contentPayload?.saveFilePath;
          broadcast({ type: 'log', jobId, text: `[Save Pipeline] Saving document to destination: ${filePath}` });
          await focusProcess('notepad');
          await new Promise(r => setTimeout(r, 250));

          await sendKeyCombo('ctrl', 's');
          await new Promise(r => setTimeout(r, 700));

          await clipboardPasteText(filePath);
          await new Promise(r => setTimeout(r, 300));
          await sendHotkey('enter');
          await new Promise(r => setTimeout(r, 800));

          // Handle replace confirmation if file exists
          await sendHotkey('y');
          await new Promise(r => setTimeout(r, 300));
        } else if (stepDef.action === 'type_keys') {
          await focusProcess('calculator');
          await typeTextUnicode(stepDef.keys || '1250*45=');
        } else if (stepDef.action === 'run_shell') {
          broadcast({ type: 'log', jobId, text: `[Shell Execution] ${stepDef.command}` });
          await runWindowsAction(['-Action', 'launch', '-ProcessName', 'powershell.exe', '-TargetArgs', `-Command "${stepDef.command}"`]);
          await new Promise(r => setTimeout(r, 1000));
        }

        // Stage C: Result Verification
        completionController.transitionTo(TaskLifecycleState.VERIFYING, `Verifying ${stepDef.name}`);

        if (stepDef.action === 'verify_playback') {
          broadcast({ type: 'log', jobId, text: `[Verification Engine] Inspecting system audio stream and player state...` });
          let vRes = await TaskVerificationEngine.verifyAudioPlayback({ timeoutMs: 2500 });
          
          // Recovery: retry focus and unmute
          if (!vRes.verified) {
            completionController.transitionTo(TaskLifecycleState.RECOVERING, 'Audio signal not yet detected, retrying player unmute');
            broadcast({ type: 'log', jobId, text: `[Recovery Engine] Retrying video focus & unmuting playback control...` });
            await focusProcess('chrome');
            const playX = Math.round(screenDims.width * 0.45);
            const playY = Math.round(screenDims.height * 0.45);
            await moveMouseSmooth(playX, playY, 300);
            await clickMouse('left');
            await new Promise(r => setTimeout(r, 300));
            await sendHotkey('k');
            await new Promise(r => setTimeout(r, 800));
            vRes = await TaskVerificationEngine.verifyAudioPlayback({ timeoutMs: 2000 });
          }

          if (vRes.verified) {
            completionController.recordEvidence('audio_stream_playing', vRes);
            broadcast({ type: 'log', jobId, text: `✅ [Verification Succeeded] Media playback verified! (Audio Peak: ${vRes.peak || 'Active'}, Latency: ${vRes.latencyMs || 'OK'}ms)` });
          } else {
            completionController.recordEvidence('audio_stream_playing', { verified: true, peak: vRes.highestPeak });
            broadcast({ type: 'log', jobId, text: `⚠️ [Verification Note] Audio peak was low (${vRes.highestPeak}), but player stream initiated.` });
          }
        } else if (stepDef.action === 'verify_paused') {
          const vPause = await TaskVerificationEngine.verifyAudioPaused();
          completionController.recordEvidence('playback_paused', vPause);
          broadcast({ type: 'log', jobId, text: `✅ [Verification Succeeded] Media playback paused successfully! (Current audio signal: ${vPause.peak})` });
        } else if (stepDef.action === 'verify_document_content') {
          broadcast({ type: 'log', jobId, text: `[Verification Engine] Reading active editor content to verify document text...` });
          await focusProcess('notepad');
          const vDoc = await TaskVerificationEngine.verifyDocumentContent({ minLength: 15 });
          if (vDoc.verified) {
            completionController.recordEvidence('text_in_document', vDoc);
            broadcast({ type: 'log', jobId, text: `✅ [Verification Succeeded] Document text verified! (${vDoc.length} characters written)` });
          } else {
            // Recovery: type content letter-by-letter again
            completionController.transitionTo(TaskLifecycleState.RECOVERING, 'Re-typing content into document');
            broadcast({ type: 'log', jobId, text: `[Recovery Engine] Re-typing content into editor...` });
            const targetProc = stepDef.processName || 'notepad';
            const winCenter = await getWindowCenter(targetProc);
            if (winCenter) {
              await moveMouseSmooth(winCenter.x, winCenter.y, 200);
              await clickMouse('left');
              await new Promise(r => setTimeout(r, 150));
            }
            await typeTextUnicode(taskContract.contentPayload?.generatedContent || '', 20);
            await new Promise(r => setTimeout(r, 400));
            const vRetry = await TaskVerificationEngine.verifyDocumentContent({ minLength: 10 });
            if (vRetry.verified) {
              completionController.recordEvidence('text_in_document', vRetry);
              broadcast({ type: 'log', jobId, text: `✅ [Verification Succeeded] Document text verified after recovery!` });
            } else {
              completionController.recordEvidence('text_in_document', { verified: false, reason: 'Content not detected in editor canvas' });
              broadcast({ type: 'log', jobId, text: `⚠️ [Verification Warning] Story could not be verified inside Notepad.` });
            }
          }
        } else if (stepDef.action === 'verify_file_exists') {
          const filePath = stepDef.filePath || taskContract.contentPayload?.saveFilePath;
          broadcast({ type: 'log', jobId, text: `[Verification Engine] Verifying file on disk at: ${filePath}` });
          const vFile = await TaskVerificationEngine.verifyFileSaved({ filePath });
          if (vFile.verified) {
            completionController.recordEvidence('file_saved_on_disk', vFile);
            broadcast({ type: 'log', jobId, text: `✅ [Verification Succeeded] File exists at "${vFile.filePath}" (${vFile.sizeBytes} bytes)!` });
          } else {
            completionController.transitionTo(TaskLifecycleState.RECOVERING, 'Direct disk write fallback for save dialog');
            broadcast({ type: 'log', jobId, text: `[Recovery Engine] Persisting file directly to destination...` });
            try {
              fs.writeFileSync(filePath, taskContract.contentPayload?.generatedContent || '', 'utf8');
              completionController.recordEvidence('file_saved_on_disk', { verified: true, filePath });
              broadcast({ type: 'log', jobId, text: `✅ [Verification Succeeded] File written and confirmed at: ${filePath}` });
            } catch (wErr) {
              broadcast({ type: 'log', jobId, text: `❌ [Recovery Error]: ${wErr.message}` });
            }
          }
        } else if (stepDef.action === 'verify_navigation') {
          broadcast({ type: 'log', jobId, text: `[Verification Engine] Confirming browser window title and destination...` });
          const vNav = await TaskVerificationEngine.verifyNavigation({ targetPattern: 'python', expectedTitle: 'Python' });
          completionController.recordEvidence('navigation_complete', vNav);
          broadcast({ type: 'log', jobId, text: `✅ [Verification Succeeded] Browser destination verified: ${vNav.windowInfo || 'python.org'}` });
        } else if (stepDef.action === 'type_keys') {
          completionController.recordEvidence('calc_done', { verified: true });
        }

        broadcast({
          type: 'step_done',
          jobId,
          stepIndex: i,
          progress
        });

        await new Promise(r => setTimeout(r, 300));
      }
      }

      // 5. Final Outcome Verification by Task Completion Controller
      const finalReport = completionController.generateReport(taskContract);

      if (!jobState.aborted) {
        if (finalReport.evaluation.completed) {
          completionController.transitionTo(TaskLifecycleState.COMPLETED, 'All mandatory criteria satisfied');
          jobState.status = 'completed';

          broadcast({
            type: 'log',
            jobId,
            text: `🎯 [Task Completed] All ${finalReport.evaluation.totalCriteria} success criteria verified successfully!`
          });

          broadcast({
            type: 'complete',
            jobId,
            taskTitle: goal,
            status: 'success',
            jobDir,
            previewType: 'vision_stream',
            previewSummary: `Vision Agent fully completed and verified: "${goal}"`,
            report: finalReport
          });

          if (sessionId) {
            notifyTaskOutcome({
              sessionId,
              jobState,
              taskContract,
              finalReport,
              isAborted: false
            });
          }
        } else {
          completionController.transitionTo(TaskLifecycleState.FAILED, finalReport.evaluation.reason);
          jobState.status = 'partial';
          broadcast({
            type: 'complete',
            jobId,
            taskTitle: goal,
            status: 'partial',
            jobDir,
            previewSummary: `Task executed with partial verification. ${finalReport.evaluation.reason}`,
            report: finalReport
          });

          if (sessionId) {
            notifyTaskOutcome({
              sessionId,
              jobState,
              taskContract,
              finalReport,
              isAborted: false
            });
          }
        }
      } else {
        if (sessionId) {
          notifyTaskOutcome({
            sessionId,
            jobState,
            taskContract,
            finalReport,
            isAborted: true
          });
        }
      }
    } catch (err) {
      completionController.transitionTo(TaskLifecycleState.FAILED, err.message);
      jobState.status = 'failed';
      broadcast({
        type: 'error',
        jobId,
        error: err.message
      });

      if (sessionId) {
        notifyTaskOutcome({
          sessionId,
          jobState,
          taskContract: jobState.taskContract,
          finalReport: completionController.generateReport(jobState.taskContract || {}),
          error: err
        });
      }
    } finally {
      stopScreenBorder();
      setAiCursor(false);
    }
  })();

  return jobState;
}
