import { Router } from 'express';
import verifySupabaseToken from '../middleware/supabaseAuth.js';
import { isAdmin } from '../middleware/verifyAdminToken.js';
import { uploadUserAvatar, getUserProfile, createUserProfile, getUserProfileFromUsernameSlug, changeUsername, getUsernames, completeQuiz, deleteQuizScore, getUserSearchResults, addCollaborator, removeCollaborator, getCollaborators } from '../controllers/userController.js';
import { upload, UploadToSupabase } from '../middleware/multer.js';
import { contentModeration } from '../middleware/contentModeration.js';
import { createRateLimiter } from '../utils/rateLimit.js';

const router = Router();
const avatarUploadRateLimit = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    name: "avatar upload",
});

router.post(
    '/uploadAvatar',
    verifySupabaseToken,
    avatarUploadRateLimit,
    contentModeration,
    upload.single('file'),
    UploadToSupabase,
    uploadUserAvatar
);

router.post(
    '/createProfile',
    verifySupabaseToken,
    createUserProfile
)

router.post('/updateUsername', verifySupabaseToken, changeUsername);

router.post('/completed-quiz', verifySupabaseToken, completeQuiz);
router.get('/all', getUsernames);
router.get('/me/admin-status', verifySupabaseToken, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ isAdmin: isAdmin(req.user.id) });
});
router.get('/:uid', getUserProfile);
router.get('/username/:usernameSlug', getUserProfileFromUsernameSlug);
router.get('/search/:query', getUserSearchResults);
router.get('/collaborators/:quiz_id', getCollaborators)
router.post('/addCollaborator', verifySupabaseToken, addCollaborator);
router.delete('/removeCollaborator', verifySupabaseToken, removeCollaborator);

router.delete('/delete-quiz-score', verifySupabaseToken, deleteQuizScore);

router.get('/', (req, res) => {
    res.send('Hello from users route');
});

export default router;
