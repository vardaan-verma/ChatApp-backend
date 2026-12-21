import type { Request, Response, NextFunction } from "express";
import multer from "multer";
import ApiError from "../utils/ApiError.js";
import { MAX_UPLOAD_SIZE_BYTES } from "../utils/fileValidation.js";
import { MAX_QR_IMAGE_BYTES } from "../utils/paymentValidation.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_SIZE_BYTES,
    files: 5,
  },
});

export const MAX_PROFILE_AVATAR_BYTES = 5 * 1024 * 1024; // 5 MiB

const qrUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_QR_IMAGE_BYTES,
    files: 1,
  },
});

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_PROFILE_AVATAR_BYTES,
    files: 1,
  },
});

export const profileAvatarUpload = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  avatarUpload.single("avatar")(req, res, (err: unknown) => {
    if (!err) return next();

    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return next(
          new ApiError(
            413,
            "Profile photo exceeds maximum allowed size of 5 MiB.",
          ),
        );
      }
      return next(new ApiError(400, err.message));
    }

    return next(err);
  });
};

export const qrImageUpload = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  qrUpload.single("qrImage")(req, res, (err: unknown) => {
    if (!err) return next();

    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return next(
          new ApiError(413, "QR image exceeds maximum allowed size of 5 MiB."),
        );
      }
      return next(new ApiError(400, err.message));
    }

    return next(err);
  });
};

export const optionalAttachmentUpload = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const contentType = req.headers["content-type"] || "";
  if (!contentType.includes("multipart/form-data")) {
    return next();
  }

  upload.array("attachments", 5)(req, res, (err: unknown) => {
    if (!err) return next();

    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return next(
          new ApiError(413, "File exceeds maximum allowed size of 25 MiB."),
        );
      }
      if (err.code === "LIMIT_FILE_COUNT") {
        return next(
          new ApiError(400, "Maximum 5 attachments allowed per message."),
        );
      }
      return next(new ApiError(400, err.message));
    }

    return next(err);
  });
};
