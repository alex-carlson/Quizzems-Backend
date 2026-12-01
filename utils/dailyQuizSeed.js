const DAILY_QUIZ_DURATION_MS = 24 * 60 * 60 * 1000;

export const getDailyQuizSeed = (timestamp = Date.now()) =>
    Math.floor(timestamp / DAILY_QUIZ_DURATION_MS).toString();
