import { strict } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness } from './harness';
import { fastCommandFeedback, matchFastCommand } from '../main/services/computer-use/fast-commands';

const h = new Harness();
const temporary = mkdtempSync(join(tmpdir(), 'klaus-fast-commands-'));

const active = { controlActive: true, guidesVisible: false };
const guidesOnly = { controlActive: false, guidesVisible: true };
const inactive = { controlActive: false, guidesVisible: false };

h.test('inactive context never intercepts fast commands', () => {
  for (const phrase of ['停', '停止', '暂停', '清标注', '往下滚', 'stop', 'pause', 'scroll down']) {
    strict.equal(matchFastCommand(phrase, inactive), null, phrase);
  }
});

h.test('matches strict Chinese and English whole-utterance fast commands when active', () => {
  for (const [text, expected] of [
    ['停', 'stop'],
    ['停！', 'stop'],
    ['请停一下', 'stop'],
    ['别动', 'stop'],
    ['stop', 'stop'],
    ['please stop now.', 'stop'],
    ['暂停', 'pause'],
    ['先暂停一下', 'pause'],
    ['等一下', 'pause'],
    ['pause', 'pause'],
    ['hold on', 'pause'],
    ['清标注', 'clear_guides'],
    ['清除标注', 'clear_guides'],
    ['把圆圈清掉', 'clear_guides'],
    ['clear guides', 'clear_guides'],
    ['clear annotations', 'clear_guides'],
    ['往下滚', 'scroll_down'],
    ['向下滚动', 'scroll_down'],
    ['下翻', 'scroll_down'],
    ['scroll down', 'scroll_down'],
    ['往上滚', 'scroll_up'],
    ['向上滑', 'scroll_up'],
    ['上翻', 'scroll_up'],
    ['scroll up', 'scroll_up'],
  ] as const) {
    const matched = matchFastCommand(text, active);
    strict.equal(matched?.kind, expected, `expected "${text}" -> ${expected}`);
  }
  strict.equal(matchFastCommand('清标注', guidesOnly)?.kind, 'clear_guides');
  strict.equal(matchFastCommand('多往下滚一点', active)?.pages, 1.5);
  strict.equal(matchFastCommand('往下滚', active)?.pages, 0.8);
  strict.equal(matchFastCommand('scroll up more', active)?.pages, 1.5);
});

h.test('rejects negations, questions, and multi-clause sentences so they pass through to the model', () => {
  for (const phrase of [
    '不要停',
    '别暂停',
    '不用清标注',
    '不用往下滚',
    'don\'t stop',
    'do not pause',
    'never clear guides',
    '要不要暂停？',
    '可以往下滚吗?',
    'should we stop?',
    '停下来然后帮我点一下右上角的保存按钮',
    'clear guides and open settings window please',
    '为什么这里停止了',
    '帮我看看屏幕上的错误',
    '',
    '   ',
  ]) {
    strict.equal(matchFastCommand(phrase, active), null, `must not match "${phrase}"`);
  }
});

h.test('returns localized feedback messages in Chinese and English', () => {
  strict.match(fastCommandFeedback('stop', 'zh'), /已停止/);
  strict.match(fastCommandFeedback('pause', 'zh'), /已暂停/);
  strict.match(fastCommandFeedback('clear_guides', 'zh'), /清除标注/);
  strict.match(fastCommandFeedback('scroll_down', 'zh'), /向下滚动/);
  strict.match(fastCommandFeedback('scroll_up', 'zh'), /向上滚动/);
  strict.match(fastCommandFeedback('stop', 'en'), /Control stopped/);
  strict.match(fastCommandFeedback('pause', 'en'), /Control paused/);
  strict.match(fastCommandFeedback('clear_guides', 'en'), /guides cleared/);
  strict.match(fastCommandFeedback('scroll_down', 'en'), /Scrolled down/);
  strict.match(fastCommandFeedback('scroll_up', 'en'), /Scrolled up/);
});

void h.finish(join(temporary, 'result.json'), 'fast-commands').then(code => {
  rmSync(temporary, { recursive: true, force: true });
  process.exit(code);
});
