import { getSupabaseClientWithToken, supabase } from "../config/supabaseClient.js";
import crypto from "crypto";
import { deleteFromR2 } from "../middleware/multer.js";

// Helper: Extract token from request
const getToken = (req) => req.headers.authorization?.split(" ")[1];

const isCollectionAuthorOrCollaborator = (collection, publicId) => {
    if (publicId === null || publicId === undefined || publicId === '') {
        return false;
    }

    const normalizedPublicId = String(publicId);
    const ownerMatches = String(collection?.author_public_id ?? '') === normalizedPublicId;
    const collaboratorMatches = Array.isArray(collection?.collaborators)
        ? collection.collaborators.some(id => String(id) === normalizedPublicId)
        : false;

    return ownerMatches || collaboratorMatches;
};

// Helper: Fetch collection by category and author_id (if provided)
const fetchCollection = async (token, category, author_id = null) => {
    let supabase = getSupabaseClientWithToken(token);

    let query = supabase
        .from("collections")
        .select("items,id,author_public_id,collaborators")
        .eq("category", category);

    if (author_id !== null && author_id !== undefined) {
        const normalizedAuthorId = String(author_id);
        query = query.or(
            `author_public_id.eq."${normalizedAuthorId}",collaborators.cs.{${normalizedAuthorId}}`
        );
    }

    // Avoid .single() (errors on 0 rows too) so we can report "not found" vs "duplicate" distinctly
    const { data, error } = await query.limit(2);
    if (error) {
        return { data: null, error };
    }
    if (!data || data.length === 0) {
        return { data: null, error: null };
    }
    if (data.length > 1) {
        console.warn(`fetchCollection: multiple collections matched category="${category}" author_id="${author_id}"; using the first match`);
    }
    return { data: data[0], error: null };
};

// Helper: Update collection items by category and author_id (if provided)
const updateCollectionItems = async (token, category, updatedItems, author_id = null) => {

    let query = getSupabaseClientWithToken(token)
        .from("collections")
        .update({ items: updatedItems })
        .eq("category", category);
    if (author_id !== null && author_id !== undefined) {
        const normalizedAuthorId = String(author_id);
        query = query.or(
            `author_public_id.eq."${normalizedAuthorId}",collaborators.cs.{${normalizedAuthorId}}`
        );
    }
    return await query.select();
};

// Generic helper: Add item to collection with common fields
const addItemToCollectionHelper = async (req, token, category, author_id, itemData, shouldUpdate = false) => {
    const { data: collection, error: fetchError } = await fetchCollection(token, category, author_id);
    if (fetchError) {
        throw new Error(`Failed to fetch collection: ${fetchError.message}`);
    }

    if (!collection) {
        throw new Error("Collection not found or access denied");
    }

    const parsedItemData = { ...itemData };

    if (parsedItemData.answer !== undefined) {
        if (Array.isArray(parsedItemData.answer)) {
            parsedItemData.answer = parsedItemData.answer;
        }
        else if (parsedItemData.answer === null || parsedItemData.answer === '') {
            parsedItemData.answer = [];
        }
        else if (typeof parsedItemData.answer === 'string') {
            try {
                const parsed = JSON.parse(parsedItemData.answer);
                parsedItemData.answer = parsed;
            } catch {
                parsedItemData.answer = [parsedItemData.answer];
            }
        }
    }

    // Remove metadata fields that shouldn't be part of the item
    const { folder, category: categoryField, isUpdate, author_id: authorIdField, forceJpeg, collection: collectionField, author_uuid, ...itemFields } = parsedItemData;

    if (!itemFields.questionType && !itemFields.answerType) {
        itemFields.questionType = 'image';
        itemFields.answerType = 'single';
    } else if (!itemFields.questionType || !itemFields.answerType) {
        // If only one is provided, require both
        throw new Error("Missing required fields: questionType and answerType are required");
    }

    // Create item with common fields
    const myItem = {
        id: itemFields.id || crypto.randomUUID(),
        numRequired: itemFields.numRequired || 1,
        correctAnswerIndex: itemFields.correctAnswerIndex || 0,
        type: itemFields.type || 'default',
        questionType: itemFields.questionType,
        answerType: itemFields.answerType,
        ...itemFields, // Spread additional fields
    };

    myItem.answer = parsedItemData.answer;

    // Add uploaded image URL as src and image if it exists
    if (req.uploadedImageUrl) {
        myItem.src = req.uploadedImageUrl;
        myItem.image = req.uploadedImageUrl;
        myItem.url = req.uploadedImageUrl;
    }

    let updatedItems;
    // Safely access collection items with proper error handling
    const existingItems = (collection && collection.items && Array.isArray(collection.items)) ? collection.items : [];

    if (shouldUpdate && existingItems.length > 0) {

        const existingIndex = existingItems.findIndex(item => item.id === myItem.id);
        if (existingIndex !== -1) {
            // Update existing item
            updatedItems = existingItems.map(item =>
                item.id === myItem.id ? { ...item, ...myItem } : item
            );
        } else {
            // Append new item
            updatedItems = [...existingItems, myItem];
        }
    } else {
        // Always append new item or create first item
        updatedItems = [...existingItems, myItem];
    }

    const { data, error } = await updateCollectionItems(
        token,
        category,
        updatedItems,
        author_id
    );

    if (error) {
        throw new Error(`Failed to update collection: ${error.message}`);
    }

    try {
        await appendCardFromItem(
            token,
            collection.id,
            myItem
        );
    } catch (rpcErr) {
        console.error("Card sync failed:", rpcErr);

        throw rpcErr;
    }

    return data;
};

const appendCardFromItem = async (token, collectionId, item) => {
    const safeItem = structuredClone(item);
    // Always use a fresh client with the token
    const supabaseWithToken = getSupabaseClientWithToken(token);

    // Check if card with this id already exists
    const { data: existingCard, error: fetchError } = await supabaseWithToken
        .from("cards")
        .select("id")
        .eq("id", safeItem.id)
        .maybeSingle();

    if (fetchError) {
        throw new Error(`Failed to check card existence: ${fetchError.message}`);
    }

    let error;

    if (safeItem.answerType !== undefined) {
        safeItem.answer_type = safeItem.answerType;
        delete safeItem.answerType;
    }
    if (safeItem.questionType !== undefined) {
        safeItem.question_type = safeItem.questionType;
        delete safeItem.questionType;
    }

    if ((safeItem.answer_type === 'multianswer' || safeItem.answer_type === 'multiplechoice') && Array.isArray(safeItem.answers)) {
        safeItem.answer = safeItem.answers;
    }

    if (existingCard) {
        // Only update fields that exist in the cards table
        const allowedFields = [
            "url", "type", "extra", "answer", "answer_type", "num_required", "question_type", "correct_answer_index", "audio", "supplemental", "question", "collection", "yt_title"
        ];
        // Merge existingCard from DB with updateFields, prioritizing updateFields
        const updateFields = { ...existingCard };
        for (const key of allowedFields) {
            if (safeItem[key] !== undefined) updateFields[key] = safeItem[key];
        }

        const { data: updatedData, error } = await supabaseWithToken
            .from("cards")
            .update(updateFields)
            .eq("id", safeItem.id)
            .select();
        if (error) {
            console.error("Supabase card update error:", error, "Fields:", updateFields);
        }
    } else {
        ({ error } = await supabaseWithToken
            .rpc("append_card_from_collection_item", {
                p_collection_id: collectionId,
                p_item: JSON.parse(JSON.stringify(safeItem))
            })
        );
    }

    if (error) {
        throw new Error(`Failed to sync card: ${error.message}`);
    }
};

export const fetchRandomItems = async (count, types) => {
    try {
        // Call the RPC function on Supabase
        const { data, error } = await supabase.rpc('get_random_cards', { p_count: count, p_types: types });

        if (error) {
            throw new Error(`Failed to fetch items: ${error.message}`);
        }

        // 'data' already contains <count> random cards
        return data;
    } catch (err) {
        throw new Error(`Unexpected error fetching random items: ${err.message}`);
    }
};

export const fetchCollectionItems = async (collectionId, isOwner) => {
    const query = supabase
        .from('cards')
        .select('*')
        .eq('collection', collectionId);

    if (!isOwner) {
        // optional safety gate (only if needed)
        query.is('id', 'not.null');
    }

    const { data, error } = await query;

    if (error) throw error;

    return data || [];
};

// add thumbnail to collection
export const AddThumbnailToCollection = async (req, res) => {
    try {

        const token = getToken(req);
        if (!token) {
            return res.status(401).json({ error: "No token provided" });
        }

        const { category } = req.body;

        if (!category || !req.uploadedImageUrl) {
            return res.status(400).json({ error: "Missing required fields" });
        }

        const { data: profile, error: profileError } = await supabase
            .from("profiles")
            .select("public_id")
            .eq("id", req.user.id)
            .maybeSingle();

        if (profileError || !profile) {
            return res.status(403).json({ error: "User profile not found" });
        }

        const publicId = profile.public_id;
        const { data: collection, error: collectionError } = await fetchCollection(token, category, publicId);

        if (collectionError) {
            return res.status(500).json({ error: "Failed to verify collection" });
        }
        if (!collection || !isCollectionAuthorOrCollaborator(collection, publicId)) {
            return res.status(403).json({ error: "Collection not found or access denied" });
        }

        getSupabaseClientWithToken(token)
            .from("collections")
            .update({ thumbnail_url: req.uploadedImageUrl })
            .eq("id", collection.id)
            .then(({ data, error }) => {
                if (error) {
                    console.error("Error updating collection thumbnail:", error);
                    return res.status(500).json({ error: "Failed to update collection thumbnail", details: error });
                }
                return res.status(200).json({ message: "Thumbnail updated successfully", data });
            })
            .catch((err) => {
                console.error("Unexpected error while updating thumbnail:", err);
                res.status(500).json({ error: "Internal Server Error", details: err.message });
            });
    } catch (err) {
        console.error("Unexpected error in AddThumbnailToCollection:", err);
        res.status(500).json({ error: "Internal Server Error", details: err.message });
    }
};

export const AddItemToCollection = async (req, res) => {
    try {
        const { category, author, author_id } = req.body;
        if (!category || !author || !req.uploadedImageUrl) {
            return res.status(400).json({ error: "Missing required fields" });
        }
        const token = getToken(req);
        if (!token) {
            return res.status(401).json({ error: "No token provided" });
        }

        const data = await addItemToCollectionHelper(req, token, category, author_id, req.body, true);
        res.status(201).json(data);
    } catch (err) {
        console.error("Unexpected error:", err);
        res.status(500).json({ error: "Internal Server Error", details: err.message });
    }
};

export const GetRandomItemsInCollection = async (req, res) => {
    try {
        const { count } = req.params;
        if (!count) return res.status(400).json({ error: "Missing required fields" });
        const { types } = req.query;
        const data = await fetchRandomItems(count, types);
        res.status(201).json(data);
    } catch (err) {
        console.error("Unexpected Error: ", err);
        res.status(500).json({ error: "Internal Server Error", details: err.message });
    }
}

export const GetItemsFromCollection = async (req, res) => {
    try {
        const { collectionId } = req.params;
        if (!collectionId) return res.status(400).json({ error: "Missing required fields" });
        const data = await fetchCollectionItems(collectionId, true);
        res.status(201).json(data);
    } catch (err) {
        console.error("Unexpected Error: ", err);
        res.status(500).json({ error: "Internal Server Error", details: err.message });
    }
}

export const GetCollectionCount = async (req, res) => {
    try {
        const { count, error } = await supabase
            .from('collections')
            .select('*', { count: 'exact', head: true })
            .eq('private', false);

        if (error) {
            return res.status(400).json({
                error: "Failed to fetch collection count",
                details: error.message,
            });
        }

        return res.status(200).json({
            count: count ?? 0,
        });

    } catch (err) {
        console.error("Unexpected Error: ", err);
        res.status(500).json({
            error: "Internal Server Error",
            details: err.message,
        });
    }
};

export const GetCardCount = async (req, res) => {
    try {
        const { count, error } = await supabase
            .from('cards')
            .select(
                `
                *,
                collections!inner (
                    id,
                    private
                )
            `,
                { count: 'exact', head: true }
            )
            .eq('collections.private', false);

        if (error) {
            return res.status(400).json({
                error: "Failed to fetch card count",
                details: error.message,
            });
        }

        return res.status(200).json({
            count: count ?? 0,
        });

    } catch (err) {
        console.error("Unexpected Error: ", err);
        res.status(500).json({
            error: "Internal Server Error",
            details: err.message,
        });
    }
};

export const AddAudioToCollection = async (req, res) => {
    try {
        const { category, author, author_id, url } = req.body;
        if (!category || !author || !url) {
            return res.status(400).json({ error: "Missing required fields" });
        }
        const token = getToken(req);
        if (!token) {
            return res.status(401).json({ error: "No token provided" });
        }

        const data = await addItemToCollectionHelper(req, token, category, author_id, req.body);
        res.status(201).json(data);
    } catch (err) {
        console.error("Unexpected error:", err);
        res.status(500).json({ error: "Internal Server Error", details: err.message });
    }
};

export const AddQuestionToCollection = async (req, res) => {
    try {
        const { category, author, question, answer, author_id } = req.body;
        if (!category || !author || !question || !answer) {
            return res.status(400).json({ error: "Missing required fields" });
        }
        const token = getToken(req);
        if (!token) {
            return res.status(401).json({ error: "No token provided" });
        }

        const data = await addItemToCollectionHelper(req, token, category, author_id, req.body);
        res.status(201).json(data);
    } catch (err) {
        console.error("Unexpected error:", err);
        res.status(500).json({ error: "Internal Server Error", details: err.message });
    }
};

export const RemoveItemFromCollection = async (req, res) => {
    try {
        const { category, itemId, author_id } = req.body;
        const token = getToken(req);

        console.log('[RemoveItemFromCollection] request start', {
            category,
            itemId,
            author_id,
            headersAuth: !!req.headers.authorization,
            user: req.user ? { id: req.user.id, email: req.user.email } : null
        });

        if (!token) {
            console.log('[RemoveItemFromCollection] missing token');
            return res.status(401).json({ error: "No token provided" });
        }

        if (!category || !itemId) {
            console.log('[RemoveItemFromCollection] missing required fields', { category, itemId });
            return res.status(400).json({ error: "Missing required fields" });
        }

        const { data: profile, error: profileError } = await supabase
            .from("profiles")
            .select("public_id")
            .eq("id", req.user.id)
            .maybeSingle();

        if (profileError) {
            console.error("Error fetching user public ID:", profileError);
            return res.status(500).json({ error: "Failed to verify user", details: profileError });
        }
        if (!profile) {
            return res.status(403).json({ error: "User profile not found" });
        }

        const publicId = profile.public_id;
        const { data: collection, error: fetchError } = await fetchCollection(token, category, publicId);

        console.log('[RemoveItemFromCollection] collection lookup result', {
            publicId,
            collectionFound: !!collection,
            collectionId: collection?.id || null,
            collectionAuthorPublicId: collection?.author_public_id || null,
            collaboratorCount: Array.isArray(collection?.collaborators) ? collection.collaborators.length : 0,
            fetchError: fetchError ? { message: fetchError.message, details: fetchError } : null
        });

        if (fetchError) {
            console.error("Error fetching collection:", fetchError);
            return res.status(500).json({ error: "Failed to fetch collection", details: fetchError });
        }

        if (!collection) {
            console.log('[RemoveItemFromCollection] access denied for collection', { category, publicId });
            return res.status(403).json({ error: "Collection not found or access denied" });
        }

        if (!isCollectionAuthorOrCollaborator(collection, publicId)) {
            console.log('[RemoveItemFromCollection] collaborator check failed', {
                category,
                publicId,
                collectionAuthorPublicId: collection.author_public_id,
                collaborators: collection.collaborators || []
            });
            return res.status(403).json({ error: "Collection not found or access denied" });
        }

        const existingItems = Array.isArray(collection.items) ? collection.items : [];

        // Find item
        const itemToDelete = existingItems.find(item => item.id === itemId);
        const updatedItems = existingItems.filter((i) => i.id !== itemId);

        console.log('[RemoveItemFromCollection] item match', {
            itemId,
            foundItem: !!itemToDelete,
            itemTitle: itemToDelete?.question || itemToDelete?.title || null,
            beforeCount: existingItems.length,
            afterCount: updatedItems.length
        });

        // -------------------------------
        // 💾 UPDATE COLLECTION
        // -------------------------------
        if (itemToDelete) {
            console.log('[RemoveItemFromCollection] updating collection items', {
                category,
                publicId,
                newItemCount: updatedItems.length
            });
            const { data: updatedCollection, error } = await supabase
                .from("collections")
                .update({ items: updatedItems })
                .eq("id", collection.id)
                .select("id")
                .maybeSingle();

            if (error) {
                console.error("Error updating collection:", error);
                return res.status(500).json({ error: "Failed to update collection", details: error });
            }
            if (!updatedCollection) {
                console.error("Collection update affected no rows:", { collectionId: collection.id });
                return res.status(500).json({ error: "Collection was not updated" });
            }
        }

        // -------------------------------
        // 🧠 DELETE FROM CARDS TABLE
        // -------------------------------
        console.log('[RemoveItemFromCollection] deleting card row', { itemId });
        const { data: deletedCards, error: cardDeleteError } = await supabase
            .from("cards")
            .delete()
            .eq("id", itemId)
            .eq("collection", collection.id)
            .select("id");

        if (cardDeleteError) {
            console.error("Error deleting card:", cardDeleteError);
            return res.status(500).json({
                error: "Failed to delete card",
                details: cardDeleteError
            });
        }
        if (!itemToDelete && deletedCards.length === 0) {
            return res.status(404).json({ error: "Item not found in collection" });
        }

        // -------------------------------
        // 🗑️ DELETE IMAGE FROM R2
        // -------------------------------
        if (itemToDelete && (itemToDelete.src || itemToDelete.image)) {
            try {
                const imageUrl = itemToDelete.src || itemToDelete.image;
                const parsedUrl = new URL(imageUrl);
                const fileName = decodeURIComponent(parsedUrl.pathname.replace(/^\/+/, ""));
                console.log('[RemoveItemFromCollection] deleting image from R2', { imageUrl, fileName });
                await deleteFromR2(fileName);
            } catch (deleteError) {
                console.error("Error deleting image from R2 storage:", deleteError);
            }
        }

        console.log('[RemoveItemFromCollection] success', {
            itemId,
            finalItemCount: updatedItems.length,
            collectionId: collection.id
        });

        return res.status(200).json({ items: updatedItems });

    } catch (err) {
        console.error("Unexpected error:", err);
        return res.status(500).json({ error: "Internal Server Error", details: err.message });
    }
};

export const EditItemInCollection = async (req, res) => {
    try {
        const { collection, id, author_id, existingItemId, isUpdate, folder, forceJpeg, author_uuid, ...updateFields } = req.body;
        const token = getToken(req);
        // hack for inconsistent collection name
        if (!token) {
            return res.status(401).json({ error: "No token provided" });
        }
        if (!collection) {
            return res.status(400).json({ error: "Missing required fields" });
        }

        // If isUpdate flag is present, use the addItemToCollectionHelper for updating
        if (isUpdate) {
            try {
                const data = await addItemToCollectionHelper(req, token, collection, author_id, req.body, true);
                // Find the updated item from the collection
                const updatedCollection = await fetchCollection(token, collection, author_id);
                const updatedItem = updatedCollection.data?.items?.find(item => item.id === req.body.id);
                return res.status(200).json({ message: "Item updated successfully", item: updatedItem, data });
            } catch (error) {
                console.error("Error updating item:", error);
                return res.status(500).json({ error: "Failed to update item", details: error.message });
            }
        }

        // Original logic for direct item editing
        if (!existingItemId) {
            return res.status(400).json({ error: "Missing existingItemId for direct edit" });
        }

        // Validate required fields if they are being updated
        if (updateFields.hasOwnProperty('questionType') && !updateFields.questionType) {
            return res.status(400).json({ error: "questionType is required" });
        }
        if (updateFields.hasOwnProperty('answerType') && !updateFields.answerType) {
            return res.status(400).json({ error: "answerType is required" });
        }

        console.log('updating!');

        const { data, error } = await fetchCollection(token, collection, author_id);
        if (error) {
            console.error("Error fetching collection:", error);
            return res.status(500).json({ error: "Failed to fetch collection", details: error });
        }

        let updatedItem = null;
        let items = data.items;
        items = items.map(item => {
            if (item.id === existingItemId) {
                updatedItem = { ...item, ...updateFields };
                return updatedItem;
            }
            return item;
        });

        const { error: updateError } = await updateCollectionItems(token, collection, items, author_id);
        if (updateError) {
            console.error("Error updating collection:", updateError);
            return res.status(500).json({ error: "Failed to update collection", details: updateError });
        } else {
            res.status(200).json({ message: "Item updated successfully", item: updatedItem });
        }
    } catch (err) {
        console.error("Unexpected error:", err);
        res.status(500).json({ error: "Internal Server Error", details: err.message });
    }
};

export const ReorderItemInCollection = async (req, res) => {
    try {
        const { category, items, author_id } = req.body;
        const token = getToken(req);
        if (!token) {
            return res.status(401).json({ error: "No token provided" });
        }
        if (!category || !items) {
            return res.status(400).json({ error: "Missing required fields" });
        }
        const { data, error } = await updateCollectionItems(token, category, items, author_id);
        if (error) {
            console.error("Error updating collection:", error);
            return res.status(500).json({ error: "Failed to update collection", details: error });
        }
        res.status(200).json(data);
    } catch (err) {
        console.error("Unexpected error:", err);
        res.status(500).json({ error: "Internal Server Error", details: err.message });
    }
};