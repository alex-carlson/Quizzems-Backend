// utils/rateLimit.js
import pLimit from 'p-limit';
export const limit = pLimit(2); // 2 concurrent requests

export const createRateLimiter = ({
    windowMs = 15 * 60 * 1000,
    max = 20,
    name = "request",
} = {}) => {
    const requests = new Map();

    return (req, res, next) => {
        const now = Date.now();
        for (const [storedKey, entry] of requests) {
            if (entry.resetAt <= now) {
                requests.delete(storedKey);
            }
        }
        const key = req.user?.id
            ? `user:${req.user.id}`
            : `ip:${req.ip || req.socket?.remoteAddress || "unknown"}`;
        const entry = requests.get(key);

        if (!entry || entry.resetAt <= now) {
            requests.set(key, { count: 1, resetAt: now + windowMs });
            res.set("X-RateLimit-Limit", String(max));
            res.set("X-RateLimit-Remaining", String(max - 1));
            res.set("X-RateLimit-Reset", String(Math.ceil((now + windowMs) / 1000)));
            return next();
        }

        entry.count += 1;
        const remaining = Math.max(0, max - entry.count);
        res.set("X-RateLimit-Limit", String(max));
        res.set("X-RateLimit-Remaining", String(remaining));
        res.set("X-RateLimit-Reset", String(Math.ceil(entry.resetAt / 1000)));

        if (entry.count > max) {
            res.set("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
            return res.status(429).json({
                error: `Too many ${name} requests. Please try again later.`,
            });
        }

        return next();
    };
};
