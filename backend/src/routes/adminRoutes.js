// src/routes/adminRoutes.js
import express from "express";
import {
  addStaffMember,
  getClinicStaff,
  loginAdmin,
} from "../controllers/adminController.js"; //[cite: 18]
import {
  registerClinicalStaff,
  resetStaffPin,
  updateStaffStatus,
} from "../controllers/staffController.js"; //[cite: 18]
import {
  getAdminAppointments,
  modifyAppointmentStatus,
} from "../controllers/appointmentController.js"; //[cite: 18]
import { identifyTenant } from "../middlewares/tenantMiddleware.js";
import { protectAdminRoute } from "../middlewares/authMiddleware.js";
import { handleStaffImageUpload } from "./staffRoutes.js";

const router = express.Router();

// 🔐 Authentication Node
router.post("/login", loginAdmin); //[cite: 18]

// Apply dynamic tenant context & authentication protection to all admin endpoints
router.use(identifyTenant);

// 📅 Live Appointment Queue Management
router.get("/appointments", protectAdminRoute, getAdminAppointments); //[cite: 18]
router.patch(
  "/appointments/:appointmentId",
  protectAdminRoute,
  modifyAppointmentStatus,
); //[cite: 18]

// 🩺 Internal Clinic Staff Framework
router.post("/staff", protectAdminRoute, addStaffMember); //[cite: 18]
router.get("/staff", protectAdminRoute, getClinicStaff); //[cite: 18]
// NOTE: multipart/form-data from dashboard needs multer before the controller,
// otherwise req.body is empty and validation fails.
router.post("/staff/register", protectAdminRoute, handleStaffImageUpload, registerClinicalStaff); //[cite: 18]
router.post("/staff/reset-pin", resetStaffPin);
// Soft deactivate / reactivate (keeps the staff record for history).
router.patch(
  "/staff/:staffId/status",
  protectAdminRoute,
  updateStaffStatus,
);

export default router;
