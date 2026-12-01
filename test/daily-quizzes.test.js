import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getDailyQuizSeed } from '../utils/dailyQuizSeed.js';

test('daily quiz seed stays stable for 24 hours and changes at expiry', () => {
    const duration = 86_400_000;
    const startOfWindow = Math.floor(1_800_000_000_000 / duration) * duration;

    assert.equal(getDailyQuizSeed(startOfWindow), getDailyQuizSeed(startOfWindow + duration - 1));
    assert.notEqual(getDailyQuizSeed(startOfWindow), getDailyQuizSeed(startOfWindow + duration));
});
