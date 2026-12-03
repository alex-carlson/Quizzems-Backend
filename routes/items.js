import { Router } from 'express';
import {
    AddItemToCollection,
    RemoveItemFromCollection,
    EditItemInCollection,
    ReorderItemInCollection,
    AddAudioToCollection,
    AddQuestionToCollection,
    AddThumbnailToCollection,
    GetRandomItemsInCollection,
    GetItemsFromCollection,
    GetCollectionCount,
    GetCardCount
} from '../controllers/itemsController.js';
import { upload, UploadToSupabase, uploadUrlToSupabase } from '../middleware/multer.js';
import verifySupabaseToken from '../middleware/supabaseAuth.js';
import { createRateLimiter } from '../utils/rateLimit.js';

const uploadRateLimit = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 20,
    name: "upload",
});
const uploadUrlRateLimit = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 10,
    name: "URL upload",
});

const router = Router();

router.get('/random/:count', (req, res, next) => {
    const { types } = req.query;
    req.query.types = Array.isArray(types)
        ? types
        : typeof types === 'string'
        ? types.split(',')
        : ['image', 'audio', 'question'];
    return GetRandomItemsInCollection(req, res, next);
});

router.get(
    '/collection-items/:collectionId',
    GetItemsFromCollection
)

router.get('/collectionCount', GetCollectionCount)
router.get('/cardCount', GetCardCount)

router.post(
    '/upload',
    verifySupabaseToken,
    uploadRateLimit,
    upload.single('file'),
    UploadToSupabase,
    AddItemToCollection
);

router.post('/upload-url', verifySupabaseToken, uploadUrlRateLimit, uploadUrlToSupabase, AddItemToCollection);
router.post('/add-audio', verifySupabaseToken, uploadRateLimit, upload.single('file'), AddAudioToCollection);
router.post('/add-question', verifySupabaseToken, uploadRateLimit, upload.single('file'), AddQuestionToCollection);
router.post('/add-thumbnail', verifySupabaseToken, uploadRateLimit, upload.single('file'), UploadToSupabase, AddThumbnailToCollection);

router.post('/remove', verifySupabaseToken, RemoveItemFromCollection);
router.post('/edit', verifySupabaseToken, EditItemInCollection);
router.post('/reorder', verifySupabaseToken, ReorderItemInCollection);

router.delete('/delete', verifySupabaseToken, RemoveItemFromCollection);

// Static route
router.get('/', verifySupabaseToken, (req, res) => {
    res.json({ message: 'You are authenticated!' });
});

export default router;