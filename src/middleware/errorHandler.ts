import type { ErrorRequestHandler } from "express";
import ApiError from "../utils/ApiError.js";

export const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  void next;
  const errorDetails = {
    path: req.path,
    method: req.method,
    ip: req.ip,
    timestamp: new Date().toISOString(),
    errorMessage: err.message,
    stack: process.env.NODE_ENV === "development" ? err.stack : undefined,
  };

  if (err instanceof ApiError) {
    console.error(`[API Error] ${err.statusCode} - ${err.message}`, err.errors);
    res.status(err.statusCode).json({
      success: false,
      message: err.message,
      errors: err.errors,
    });
    return;
  }

  if (err.message === "Too many requests, please try again later.") {
    console.warn("Rate limit exceeded:", {
      path: req.path,
      ip: req.ip,
      timestamp: new Date().toISOString(),
    });
    res.status(429).json({
      success: false,
      message: err.message,
    });
    return;
  }

  console.error("Unhandled Error:", errorDetails);
  res.status(500).json({
    success: false,
    message: "Internal server error",
    error:
      process.env.NODE_ENV === "development"
        ? err.message
        : "Something went wrong",
  });
};
