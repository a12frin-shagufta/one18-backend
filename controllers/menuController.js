/* ======================
   ADD MENU ITEM
====================== */
import slugify from "slugify";
import MenuItem from "../models/MenuItem.js";
import mongoose from "mongoose";

import { PutObjectCommand } from "@aws-sdk/client-s3";
import crypto from "crypto";
import { r2 } from "../config/r2.js";
import sharp from "sharp";

// ✅ helper upload function
const uploadFileToR2 = async (file) => {
  // ✅ compress image before upload
  const compressedBuffer = await sharp(file.buffer)
    .resize(1400) // max width
    .jpeg({ quality: 70 }) // reduce size
    .toBuffer();

  const fileName = `menu/${crypto.randomBytes(16).toString("hex")}.jpg`;

  await r2.send(
    new PutObjectCommand({
      Bucket: process.env.R2_BUCKET_NAME,
      Key: fileName,
      Body: compressedBuffer,
      ContentType: "image/jpeg",
    }),
  );

  return `${process.env.R2_PUBLIC_URL}/${fileName}`;
};

export const addMenuItem = async (req, res) => {
  try {
    const {
      name,
      description,
      servingInfo,
      category,
      subcategory,
      variants,
      branches,
      preorder,
      isBestSeller,
      festival,
      stock,
      addOns
    } = req.body;

    if (!name || !category || !variants) {
      return res.status(400).json({ message: "Missing fields" });
    }

    const parsedVariants =
      typeof variants === "string" ? JSON.parse(variants) : variants;

      const parsedAddOns = addOns ? (typeof addOns === "string" ? JSON.parse(addOns) : addOns) : [];

    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ message: "At least one image required" });
    }

    // ✅ Upload all images to R2
    const imageUrls = [];
    for (const file of req.files) {
      const url = await uploadFileToR2(file);
      imageUrls.push(url);
    }

    const slug = slugify(name, { lower: true, strict: true });
    const stockValue = Math.max(0, Number(stock) || 0);
    const menuItem = await MenuItem.create({
      name: name.trim(),
      slug,
      description: description?.trim() || "",
      servingInfo: servingInfo?.trim() || "",
      category,
      subcategory: subcategory || null,
      images: imageUrls,
      variants: parsedVariants,
        addOns: parsedAddOns,  
      branches: branches ? JSON.parse(branches) : [],
      preorder: preorder ? JSON.parse(preorder) : { enabled: false },
      festival: festival || null,
      isBestSeller: isBestSeller === "true" || isBestSeller === true,
      stock: stockValue,
    });

    res.json({ success: true, menuItem });
  } catch (err) {
    console.error("ADD MENU ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

/* ======================
   GET MENU
====================== */
export const getMenu = async (req, res) => {
  try {
    const { branch, festival } = req.query;

    const query = {
      $or: [{ isAvailable: true }, { isAvailable: { $exists: false } }],
    };

    if (festival && mongoose.Types.ObjectId.isValid(festival)) {
      query.festival = festival;
    } else if (branch && mongoose.Types.ObjectId.isValid(branch)) {
      query.branches = branch;
    }
    const menu = await MenuItem.find(query)
      .populate("category", "name")
      .populate("subcategory", "name")
      .populate("festival", "name slug bannerImage isActive")
      .sort({ isBestSeller: -1, createdAt: -1 });

    res.json(menu);
  } catch (err) {
    console.error("GET MENU ERROR:", err);
    res.status(500).json({ message: "Failed to load menu" });
  }
};

/* ======================
   UPDATE MENU ITEM
====================== */
export const updateMenuItem = async (req, res) => {
  try {
    const {
      name,
      description,
      servingInfo,
      category,
      subcategory,
      variants,
      branches,
      preorder,
      isBestSeller,
      stock,
      removedImages,
      inStock,
      isAvailable,
      festival,
      addOns
    } = req.body;

    let removed = [];
    try {
      removed = removedImages ? JSON.parse(removedImages) : [];
    } catch {
      removed = [];
    }

    const parsedVariants =
      typeof variants === "string" ? JSON.parse(variants) : variants;

      const parsedAddOns = addOns ? (typeof addOns === "string" ? JSON.parse(addOns) : addOns) : [];

    const item = await MenuItem.findById(req.params.id);
    if (!item) {
      return res.status(404).json({ message: "Menu item not found" });
    }

    let finalImages = [...item.images]; // start from existing DB images

// Parse ordered existing
let orderedExisting = null;
try {
  orderedExisting = req.body.orderedExistingImages
    ? JSON.parse(req.body.orderedExistingImages)
    : null;
} catch {
  orderedExisting = null;
}

// If frontend sent ordered list → use it
if (orderedExisting && Array.isArray(orderedExisting)) {
  finalImages = orderedExisting;
}

// Remove deleted images
if (removed.length > 0) {
  finalImages = finalImages.filter((img) => !removed.includes(img));
}

// Upload new images
if (req.files && req.files.length > 0) {
  for (const file of req.files) {
    const url = await uploadFileToR2(file);
    finalImages.push(url);
  }
}
    const stockValue = Math.max(0, Number(stock) || 0);
    const update = {
      name: name.trim(),
      // slug: slugify(name, { lower: true, strict: true }),
      description: description?.trim() || "",
      servingInfo: servingInfo?.trim() || "",
      category,
      subcategory,
      festival: festival && festival !== "null" ? festival : null,
      variants: parsedVariants,
      branches: branches ? JSON.parse(branches) : item.branches,
      preorder: preorder ? JSON.parse(preorder) : item.preorder,
      isBestSeller: isBestSeller === "true",
      stock: stockValue,

      isAvailable: isAvailable !== undefined ? isAvailable === "true" || isAvailable === true : item.isAvailable,
      images: finalImages,
      addOns: parsedAddOns,
    };

    const updatedItem = await MenuItem.findByIdAndUpdate(
      req.params.id,
      update,
      {
        new: true,
      },
    );

    res.json({ success: true, item: updatedItem });
  } catch (err) {
    console.error("UPDATE MENU ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

/* ======================
   DELETE MENU ITEM
====================== */
/* ======================
   DUPLICATE MENU ITEM
   Copies everything (variants, add-on rules, branches, preorder, images)
   into a new UNPUBLISHED item so an admin can tweak a name/price instead of
   rebuilding a complex bundle from scratch.
====================== */
export const duplicateMenuItem = async (req, res) => {
  try {
    const source = await MenuItem.findById(req.params.id).lean();
    if (!source) {
      return res.status(404).json({ message: "Menu item not found" });
    }

    // strip identity + mongo bookkeeping
    delete source._id;
    delete source.__v;
    delete source.createdAt;
    delete source.updatedAt;

    // slug is unique, so find a name/slug pair that's actually free
    const baseName = (req.body?.name || `${source.name} (Copy)`).trim();
    let name = baseName;
    let slug = slugify(name, { lower: true, strict: true });

    for (let n = 2; await MenuItem.exists({ slug }); n++) {
      name = `${baseName} ${n}`;
      slug = slugify(name, { lower: true, strict: true });
      if (n > 50) {
        return res
          .status(409)
          .json({ message: "Too many copies of this item — rename one first" });
      }
    }

    const copy = await MenuItem.create({
      ...source,
      name,
      slug,
      // A duplicate is a draft. Never let a half-edited copy go live, and don't
      // silently widen a promo to a second item.
      isAvailable: false,
      isPromoEligible: false,
      // NOTE: images are the SAME R2 URLs as the original. deleteMenuItem only
      // removes the document, not the files, so deleting either one is safe.
    });

    res.status(201).json({ success: true, item: copy });
  } catch (err) {
    console.error("DUPLICATE MENU ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

/* ======================
   SET PUBLISH STATE
   The admin list used to flip this with a full PUT that omitted addOns,
   subcategory and festival — which wiped them. This touches one field only.
====================== */
export const setPublishState = async (req, res) => {
  try {
    const isAvailable =
      req.body?.isAvailable === true || req.body?.isAvailable === "true";

    const item = await MenuItem.findByIdAndUpdate(
      req.params.id,
      { isAvailable },
      { new: true },
    );

    if (!item) {
      return res.status(404).json({ message: "Menu item not found" });
    }

    res.json({ success: true, isAvailable: item.isAvailable });
  } catch (err) {
    console.error("SET PUBLISH ERROR:", err);
    res.status(500).json({ message: err.message });
  }
};

export const deleteMenuItem = async (req, res) => {
  try {
    await MenuItem.findByIdAndDelete(req.params.id);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/* ======================
   GET MENU ITEM BY ID
====================== */
export const getMenuItemById = async (req, res) => {
  try {
    const item = await MenuItem.findById(req.params.id)
      .populate("category", "name")
      .populate("subcategory", "name")
      .populate("festival", "name");

    if (!item) {
      return res.status(404).json({ message: "Menu item not found" });
    }

    res.json(item);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

export const getMenuItemBySlug = async (req, res) => {
  try {
    const item = await MenuItem.findOne({ slug: req.params.slug })
      .populate("category", "name")
      .populate("subcategory", "name")
      .populate("festival", "name slug bannerImage isActive");

    if (!item) {
      return res.status(404).json({ message: "Menu item not found" });
    }

    res.json(item);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

/* ======================
   ADMIN MENU
====================== */
export const getAdminMenu = async (req, res) => {
  try {
    const menu = await MenuItem.find()
      .populate("category", "name")
      .populate("subcategory", "name")
      .populate("festival", "name")
      .sort({ createdAt: -1 });

    res.json(menu);
  } catch (err) {
    console.error("ADMIN MENU ERROR:", err);
    res.status(500).json({ message: "Failed to load admin menu" });
  }
};