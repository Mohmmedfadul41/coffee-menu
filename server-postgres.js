require("dotenv").config();
const express = require("express");
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const cloudinary = require("cloudinary").v2;
const db = require("./database-postgres");

const app = express();
const PORT = process.env.PORT || 4000;

/* ==================================================
   UPLOAD IMAGES
================================================== */

const imagesDirectory = path.join(__dirname, "public", "images");
fs.mkdirSync(imagesDirectory, { recursive: true });

cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
});

const upload = multer({
    storage: multer.memoryStorage()
});


function uploadToCloudinary(file) {
    return new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
            { folder: "quaint-menu" },
            (error, result) => {
                if (error) {
                    return reject(error);
                }

                resolve(result.secure_url);
            }
        );

        stream.end(file.buffer);
    });
}
/* ==================================================
   MIDDLEWARE
================================================== */

app.use(express.static(path.join(__dirname, "public")));
app.use("/admin", express.static(path.join(__dirname, "admin")));
app.use(express.json());

function verifyImportSecret(req, res, next) {
    const secret = req.headers["x-import-secret"];

    if (!process.env.IMPORT_SECRET) {
        return res.status(500).json({ error: "Import secret is not configured" });
    }

    if (secret !== process.env.IMPORT_SECRET) {
        return res.status(401).json({ error: "Unauthorized" });
    }

    next();
}

function parseJsonArray(value) {
    if (Array.isArray(value)) return value;

    let parsed = value || "[]";
    try {
        parsed = JSON.parse(parsed);
        if (typeof parsed === "string") parsed = JSON.parse(parsed);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

/* ==================================================
   ADMIN DASHBOARD
================================================== */

app.get("/admin", (req, res) => {
    res.sendFile(path.join(__dirname, "admin", "index.html"));
});

/* ==================================================
   OLD MENU JSON (kept for compatibility)
================================================== */

app.get("/api/menu", (req, res) => {
    const filePath = path.join(__dirname, "data", "menu.json");

    fs.readFile(filePath, "utf8", (err, data) => {
        if (err) {
            console.error("Error reading menu.json:", err);
            return res.status(500).json({ error: "Cannot read menu.json" });
        }

        try {
            res.json(JSON.parse(data));
        } catch (error) {
            console.error("JSON Error:", error);
            res.status(500).json({ error: "Invalid JSON" });
        }
    });
});

/* ==================================================
   IMPORT MENU ITEMS
================================================== */

app.post("/api/import-menu", verifyImportSecret, async (req, res) => {
    const items = req.body.items;

    if (!Array.isArray(items)) {
        return res.status(400).json({ error: "Items must be an array" });
    }

    const sql = `
        INSERT INTO menu_items (
            name, description, price, category, image,
            notes, roast, ingredients, available, featured
        )
        SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
        WHERE NOT EXISTS (
            SELECT 1 FROM menu_items WHERE name = $11
        )
    `;

    let imported = 0;
    let skipped = 0;

    for (const item of items) {
        if (!item.name || item.price === undefined || !item.category) {
            skipped++;
            continue;
        }

        try {
            const result = await db.query(sql, [
                item.name,
                item.description || "",
                item.price,
                item.category,
                item.image || "",
                item.notes || "[]",
                item.roast || "",
                item.ingredients || "[]",
                item.available ?? 1,
                item.featured ?? 0,
                item.name
            ]);

            if (result.rowCount > 0) imported++;
            else skipped++;
        } catch (error) {
            console.error("Import error:", error);
            skipped++;
        }
    }

    res.json({ message: "Import completed", imported, skipped });
});

/* ==================================================
   UPDATE DUPLICATE MENU ITEMS
================================================== */

app.put("/api/update-duplicate-items", verifyImportSecret, async (req, res) => {
    const items = req.body.items;

    if (!Array.isArray(items) || items.length !== 3) {
        return res.status(400).json({ error: "Exactly 3 items are required" });
    }

    const allowedIds = [17, 15, 13];
    const sql = `
        UPDATE menu_items SET
            description = $1,
            price = $2,
            category = $3,
            image = $4,
            notes = $5,
            roast = $6,
            ingredients = $7,
            available = $8,
            featured = $9
        WHERE id = $10 AND name = $11
    `;

    let updated = 0;

    try {
        for (const item of items) {
            if (
                !allowedIds.includes(item.targetId) ||
                !item.name ||
                item.price === undefined ||
                !item.category
            ) {
                return res.status(400).json({ error: "Invalid item data" });
            }

            const result = await db.query(sql, [
                item.description || "",
                item.price,
                item.category,
                item.image || "",
                item.notes || "[]",
                item.roast || "",
                item.ingredients || "[]",
                item.available ?? 1,
                item.featured ?? 0,
                item.targetId,
                item.name
            ]);

            if (result.rowCount === 0) {
                return res.status(404).json({
                    error: "Product not found",
                    targetId: item.targetId
                });
            }

            updated++;
        }

        res.json({ message: "Update completed", updated });
    } catch (error) {
        console.error("Duplicate update error:", error);
        res.status(500).json({ error: "Update failed" });
    }
});

/* ==================================================
   ALL MENU ITEMS FROM POSTGRESQL
================================================== */

app.get("/api/menu-db", async (req, res) => {
    try {
        const result = await db.query(`
            SELECT * FROM menu_items ORDER BY id DESC
        `);
        res.json({ items: result.rows });
    } catch (error) {
        console.error("Database error:", error);
        res.status(500).json({ error: "Cannot read database" });
    }
});

/* ==================================================
   MOST ORDERED / FEATURED ITEMS
================================================== */

app.get("/api/menu-db/featured", async (req, res) => {
    try {
        const result = await db.query(`
            SELECT * FROM menu_items
            WHERE featured = 1 AND available = 1
            ORDER BY id DESC
        `);
        res.json({ items: result.rows });
    } catch (error) {
        console.error("Featured items error:", error);
        res.status(500).json({ error: "Cannot read most ordered items" });
    }
});

/* ==================================================
   FIX MENU DATA
================================================== */

app.get("/api/fix-menu", async (req, res) => {
    try {
        const result = await db.query(`
            SELECT id, notes, ingredients FROM menu_items
        `);

        for (const item of result.rows) {
            const notes = parseJsonArray(item.notes);
            const ingredients = parseJsonArray(item.ingredients);

            await db.query(`
                UPDATE menu_items
                SET notes = $1, ingredients = $2
                WHERE id = $3
            `, [JSON.stringify(notes), JSON.stringify(ingredients), item.id]);
        }

        res.json({ message: "Ã˜ÂªÃ™â€¦ Ã˜ÂªÃ™â€ Ã˜Â¸Ã™Å Ã™Â Ã˜Â¨Ã™Å Ã˜Â§Ã™â€ Ã˜Â§Ã˜Âª Ã˜Â§Ã™â€žÃ™â€¦Ã™â€ Ã™Å Ã™Ë† Ã˜Â¨Ã™â€ Ã˜Â¬Ã˜Â§Ã˜Â­ Ã¢Å“â€¦" });
    } catch (error) {
        console.error("Fix menu error:", error);
        res.status(500).json({ error: error.message });
    }
});

/* ==================================================
   ADD MENU ITEM
================================================== */

app.post("/api/menu-db", upload.single("image"), async (req, res) => {
    const {
        name,
        description,
        price,
        category,
        notes,
        roast,
        ingredients,
        allergens
    } = req.body;

   let image = "";

try {
    if (req.file) {
        image = await uploadToCloudinary(req.file);
    }
} catch (error) {
    console.error("Cloudinary upload error:", error);
    return res.status(500).json({
        error: "Image upload failed"
    });
}
    const parsedNotes = notes || "[]";
    const parsedIngredients = ingredients || "[]";
    const parsedAllergens = allergens || "[]";

    try {
        const result = await db.query(`
            INSERT INTO menu_items (
                name, description, price, category,
                image, notes, roast, ingredients, allergens
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            RETURNING id
        `, [
            name,
            description,
            price,
            category,
            image,
            parsedNotes,
            roast || "",
            parsedIngredients,
            parsedAllergens
        ]);

        res.json({
            message: "Item added successfully",
            id: result.rows[0].id
        });
    } catch (error) {
        console.error("Insert error:", error);
        res.status(500).json({ error: "Cannot add menu item" });
    }
});

/* ==================================================
   UPDATE AVAILABILITY
================================================== */

app.put("/api/menu-db/:id/availability", async (req, res) => {
    const id = req.params.id;
    const { available } = req.body;
    const availabilityValue = available ? 1 : 0;

    try {
        const result = await db.query(`
            UPDATE menu_items SET available = $1 WHERE id = $2
        `, [availabilityValue, id]);

        if (result.rowCount === 0) {
            return res.status(404).json({ error: "Item not found" });
        }

        res.json({ message: "Availability updated", available: availabilityValue });
    } catch (error) {
        console.error("Availability error:", error);
        res.status(500).json({ error: "Cannot update availability" });
    }
});

/* ==================================================
   MOST ORDERED / FEATURED STATUS
================================================== */

app.put("/api/menu-db/:id/featured", async (req, res) => {
    const id = req.params.id;
    const featured = req.body.featured ? 1 : 0;

    try {
        const result = await db.query(`
            UPDATE menu_items SET featured = $1 WHERE id = $2
        `, [featured, id]);

        if (result.rowCount === 0) {
            return res.status(404).json({ error: "Item not found" });
        }

        res.json({ message: "Most ordered status updated", featured });
    } catch (error) {
        console.error("Featured update error:", error);
        res.status(500).json({ error: "Cannot update most ordered status" });
    }
});

/* ==================================================
   DELETE MENU ITEM
================================================== */

app.delete("/api/menu-db/:id", async (req, res) => {
    const id = req.params.id;

    try {
        const result = await db.query(`
            DELETE FROM menu_items WHERE id = $1
        `, [id]);

        if (result.rowCount === 0) {
            return res.status(404).json({ error: "Item not found" });
        }

        res.json({ message: "Item deleted successfully" });
    } catch (error) {
        console.error("Delete error:", error);
        res.status(500).json({ error: "Cannot delete menu item" });
    }
});

/* ==================================================
   UPDATE MENU ITEM
================================================== */

app.put("/api/menu-db/:id", upload.single("image"), async (req, res) => {
    const id = req.params.id;

    const {
        name,
        description,
        price,
        category,
        notes,
        roast,
        ingredients,
        allergens
    } = req.body;

    try {
        const currentItem = await db.query(
            "SELECT image FROM menu_items WHERE id = $1",
            [id]
        );

        if (currentItem.rowCount === 0) {
            return res.status(404).json({
                error: "Item not found"
            });
        }

        let image = currentItem.rows[0].image || "";

        if (req.file) {
            try {
                image = await uploadToCloudinary(req.file);
            } catch (uploadError) {
                console.error("Cloudinary upload error:", uploadError);

                return res.status(500).json({
                    error: "Image upload failed"
                });
            }
        }

        const result = await db.query(`
            UPDATE menu_items SET
                name = $1,
                description = $2,
                price = $3,
                category = $4,
                image = $5,
                notes = $6,
                roast = $7,
                ingredients = $8,
                allergens = $9
            WHERE id = $10
        `, [
            name,
            description,
            price,
            category,
            image,
            notes || "[]",
            roast || "",
            ingredients || "[]",
            allergens || "[]",
            id
        ]);

        if (result.rowCount === 0) {
            return res.status(404).json({
                error: "Item not found"
            });
        }

        res.json({
            message: "Item updated successfully"
        });

    } catch (error) {
        console.error("Update error:", error);

        res.status(500).json({
            error: "Cannot update menu item"
        });
    }
});
/* ==================================================
   DATABASE TEST
================================================== */

app.get("/test-db", async (req, res) => {
    try {
        const result = await db.query(`
            SELECT
                current_database() AS database,
                inet_server_addr() AS server_address,
                inet_server_port() AS server_port,
                (SELECT COUNT(*) FROM menu_items) AS products
        `);
        res.json({
            message: "PostgreSQL connection works!",
            ...result.rows[0]
        });
    } catch (error) {
        console.error("Database test error:", error.message);
        res.status(500).json({ error: "PostgreSQL connection failed" });
    }
});

/* ==================================================
   START SERVER
================================================== */

async function startServer() {
    try {
        await db.query("SELECT 1");
        console.log("PostgreSQL database connected!");
        app.listen(PORT, "0.0.0.0", () => {
            console.log(`Server running on port ${PORT}`);
        });
    } catch (error) {
        console.error("Could not connect to PostgreSQL:", error.message);
        process.exit(1);
    }
}

startServer();

