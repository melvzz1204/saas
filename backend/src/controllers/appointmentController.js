// src/controllers/appointmentController.js
import mongoose from "mongoose";
import Appointment from "../models/appointmentModel.js";
import Treatment from "../models/treatmentModel.js";
import DentalService from "../models/dentalServicePrice.js";
import Clinic from "../models/clinicModel.js";
// 1. Book Appointment
export const bookAppointment = async (req, res) => {
  try {
    // 🆕 ADDED: Extract dentistId from req.body
    const { patientId, service, services, date, time, dentistId } = req.body;

    let rawClinicId =
      req.body.clinicId || req.headers["x-clinic-id"] || req.clinicId;

    if (typeof rawClinicId === "string" && rawClinicId.includes(",")) {
      rawClinicId = rawClinicId.split(",")[0];
    }

    const clinicId = String(rawClinicId || "").trim();
    const cleanPatientId = String(patientId || "").trim();

    // 🆕 MULTI-SERVICE: normalize `services[]` + legacy `service` into one array
    const normalizeServices = (single, multi) => {
      const out = [];
      if (Array.isArray(multi)) out.push(...multi);
      else if (typeof multi === "string" && multi.trim()) out.push(multi);
      if (single && typeof single === "string" && single.trim())
        out.push(single);
      // dedupe + trim + drop empties
      return [...new Set(out.map((s) => String(s).trim()).filter(Boolean))];
    };
    const serviceList = normalizeServices(service, services);

    if (!clinicId || !cleanPatientId || !serviceList.length || !date || !time) {
      return res.status(400).json({
        success: false,
        message: "Missing required booking details or tenant headers.",
      });
    }

    if (
      !mongoose.Types.ObjectId.isValid(clinicId) ||
      !mongoose.Types.ObjectId.isValid(cleanPatientId)
    ) {
      return res.status(422).json({
        success: false,
        message: `Unprocessable Entity: Invalid Hex Format. (Clinic: ${clinicId}, Patient: ${cleanPatientId})`,
      });
    }

    // 🆕 ADDED: Validate dentistId before saving
    let validDentistId = null;
    if (dentistId && mongoose.Types.ObjectId.isValid(dentistId)) {
      validDentistId = new mongoose.Types.ObjectId(dentistId);
    }

    const newAppointment = await Appointment.create({
      clinicId: new mongoose.Types.ObjectId(clinicId),
      patientId: new mongoose.Types.ObjectId(cleanPatientId),
      dentistId: validDentistId, // 🆕 ADDED: Save it to the database!
      service: serviceList[0],
      services: serviceList,
      date,
      time,
      status: "Pending",
    });

    // WebSockets Broadcast
    const ioInstance = global.io;
    if (ioInstance) {
      ioInstance.emit("pipeline-update", {
        message: "A new appointment reservation has been added.",
        appointmentId: newAppointment._id,
      });
    }

    return res.status(201).json({ success: true, data: newAppointment });
  } catch (error) {
    console.error("❌ bookAppointment Error:", error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// 2. Get Patient Appointments (With Dynamic Population)
export const getPatientAppointments = async (req, res) => {
  try {
    const { patientId } = req.params;

    if (!patientId || !mongoose.Types.ObjectId.isValid(patientId)) {
      return res.status(422).json({
        success: false,
        message: "Unprocessable Entity: Malformed patient routing parameter.",
      });
    }

    const appointments = await Appointment.find({
      patientId: new mongoose.Types.ObjectId(String(patientId).trim()),
    })
      .populate("clinicId", "name slug address phone")
      .populate("dentistId", "fullName specialization role")
      .sort({ createdAt: -1 });

    // Attach lightweight billing context so the patient dashboard can surface
    // balance / payment status without extra round-trips.
    const appointmentIds = appointments
      .map((a) => a._id)
      .filter(Boolean);
    const treatments = appointmentIds.length
      ? await Treatment.find({
          appointmentId: { $in: appointmentIds },
        })
          .select("appointmentId billingAmount status procedureName")
          .lean()
      : [];
    const treatmentByAppointment = {};
    treatments.forEach((t) => {
      if (t.appointmentId) {
        treatmentByAppointment[String(t.appointmentId)] = t;
      }
    });

    const serviceNames = [
      ...new Set(
        appointments.flatMap((a) => {
          const list =
            Array.isArray(a.services) && a.services.length
              ? a.services
              : a.service
                ? [a.service]
                : [];
          return list;
        }).filter(Boolean),
      ),
    ];
    const services = serviceNames.length
      ? await DentalService.find({ name: { $in: serviceNames } })
          .select("name basePricePhp")
          .lean()
      : [];
    const priceByService = {};
    services.forEach((s) => {
      priceByService[s.name] = s.basePricePhp;
    });

    const getServiceList = (a) =>
      Array.isArray(a.services) && a.services.length
        ? a.services
        : a.service
          ? [a.service]
          : [];
    const sumServicePrices = (list) =>
      list.reduce((sum, n) => sum + Number(priceByService[n] ?? 0), 0);

    const data = appointments.map((a) => {
      const raw = a.toJSON();
      // 🆕 Always expose normalized services[] for new multi-service UI
      raw.services = getServiceList(a);
      const tx = treatmentByAppointment[String(a._id)];
      const txPendingBill =
        tx && String(tx.status || "").toUpperCase() === "COMPLETED_PENDING_BILL";
      const requiresPayment = Boolean(txPendingBill);
      const amount = Number(
        tx?.billingAmount ?? sumServicePrices(raw.services) ?? 0,
      );
      return {
        ...raw,
        billing: {
          amount,
          status: requiresPayment ? "unpaid" : "settled",
          treatmentStatus: tx?.status || null,
        },
      };
    });

    return res.status(200).json({ success: true, data });
  } catch (error) {
    console.error("❌ Exception inside getPatientAppointments:", error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// 3. Get Admin Appointments
export const getAdminAppointments = async (req, res) => {
  try {
    let tenantClinicId = req.headers["x-clinic-id"] || req.clinicId;

    if (typeof tenantClinicId === "string" && tenantClinicId.includes(",")) {
      tenantClinicId = tenantClinicId.split(",")[0];
    }

    const cleanClinicId = String(tenantClinicId || "").trim();

    if (!cleanClinicId || !mongoose.Types.ObjectId.isValid(cleanClinicId)) {
      return res.status(400).json({
        success: false,
        message: "Tenant identification contextual header is required.",
      });
    }

    const appointments = await Appointment.find({
      clinicId: new mongoose.Types.ObjectId(cleanClinicId),
    })
      .populate("patientId", "firstName lastName email phone")
      .populate("dentistId", "fullName specialization")
      .sort({ createdAt: -1 });

    // Attach computed billing amount (sum of selected service prices) for
    // multi-service appointments so the admin queue/reporting can use it.
    try {
      const serviceNames = [
        ...new Set(
          appointments.flatMap((a) => {
            const list =
              Array.isArray(a.services) && a.services.length
                ? a.services
                : a.service
                  ? [a.service]
                  : [];
            return list;
          }).filter(Boolean),
        ),
      ];
      const services = serviceNames.length
        ? await DentalService.find({ name: { $in: serviceNames } })
            .select("name basePricePhp")
            .lean()
        : [];
      const priceByService = {};
      services.forEach((s) => {
        priceByService[s.name] = s.basePricePhp;
      });
      appointments.forEach((a) => {
        const list =
          Array.isArray(a.services) && a.services.length
            ? a.services
            : a.service
              ? [a.service]
              : [];
        const computed = list.reduce(
          (sum, n) => sum + Number(priceByService[n] ?? 0),
          0,
        );
        const finalAmount =
          a.amount !== null && a.amount !== undefined ? a.amount : computed;
        a.amount = finalAmount;
        if (!a.billing) a.billing = {};
        a.billing.amount = finalAmount;
      });
    } catch (priceErr) {
      console.warn("⚠️ Failed to attach billing amounts:", priceErr.message);
    }

    return res.status(200).json({ success: true, data: appointments });
  } catch (error) {
    console.error("❌ Exception inside getAdminAppointments:", error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// 4. Modify Appointment Status
export const modifyAppointmentStatus = async (req, res) => {
  try {
    const { appointmentId } = req.params;
    const { status, amount } = req.body;

    if (!appointmentId || !mongoose.Types.ObjectId.isValid(appointmentId)) {
      return res.status(422).json({
        success: false,
        message: "Malformed database routing parameters passed.",
      });
    }

    const updatePayload = {};
    if (status !== undefined && status !== null && status !== "") {
      updatePayload.status = status;
    }
    if (amount !== undefined && amount !== null && amount !== "") {
      updatePayload.amount = Number(amount) || 0;
    }
    if (Object.keys(updatePayload).length === 0) {
      return res.status(400).json({
        success: false,
        message: "No updatable fields provided.",
      });
    }
    const updatedAppointment = await Appointment.findByIdAndUpdate(
      appointmentId,
      updatePayload,
      { new: true, runValidators: true },
    )
      .populate("patientId")
      .populate("dentistId"); // 👈 Added population

    if (!updatedAppointment) {
      return res.status(404).json({
        success: false,
        message: "No scheduling record matched the provided signature.",
      });
    }

    const ioInstance = global.io;
    if (ioInstance && status) {
      ioInstance.emit("pipeline-update", {
        message: `Appointment status reassigned to ${updatedAppointment.status}.`,
        appointmentId: updatedAppointment._id,
      });

      // 👇 NEW: Send update directly to the patient room without refreshing!
      if (updatedAppointment.patientId) {
        const patientRoomId = String(
          updatedAppointment.patientId._id || updatedAppointment.patientId,
        );

        let doctorName = "Your doctor";
        if (updatedAppointment.dentistId) {
          doctorName =
            updatedAppointment.dentistId.fullName ||
            `Dr. ${updatedAppointment.dentistId.firstName || ""} ${updatedAppointment.dentistId.lastName || ""}`.trim();
        }

        ioInstance.to(patientRoomId).emit("status_updated", {
          appointmentId: updatedAppointment._id,
          status: updatedAppointment.status,
          dentistName: doctorName,
        });
      }
    }

    return res.status(200).json({ success: true, data: updatedAppointment });
  } catch (error) {
    console.error(
      "❌ Exception inside modifyAppointmentStatus:",
      error.message,
    );
    return res.status(500).json({ success: false, message: error.message });
  }
};

// 5. Get Today's Appointments
export const getTodayAppointments = async (req, res) => {
  try {
    const clinicId = req.headers["x-clinic-id"] || req.user?.clinicId;
    const { patientId } = req.query; // 👈 1. Check if patientId query param was sent

    const today = new Date();
    const pad = (num) => String(num).padStart(2, "0");
    const dateString = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;

    const query = {
      $or: [
        // Scheduled appointments for today/future dates.
        { date: { $gte: dateString } },
        // Lobby and chair records must remain visible even when their date is
        // empty or was stored in a different format.
        {
          status: {
            $in: ["checked-in", "waiting", "in-treatment", "treatment"],
          },
        },
        // Walk-in records have no scheduled date but must stay visible across
        // every stage of the board (including completed-pending-bill).
        { isWalkIn: true },
      ],
      status: {
        $in: [
          "Approved",
          "approved",
          "Pending",
          "pending",
          "checked-in",
          "waiting",
          "in-treatment",
          "treatment",
          "completed",
          "COMPLETED_PENDING_BILL",
        ],
      },
    };

    if (clinicId && mongoose.Types.ObjectId.isValid(String(clinicId))) {
      query.clinicId = new mongoose.Types.ObjectId(String(clinicId));
    }

    // 👈 2. If patientId is provided, filter specifically for this patient
    if (patientId && mongoose.Types.ObjectId.isValid(String(patientId))) {
      query.patientId = new mongoose.Types.ObjectId(String(patientId));
    }

    const allAppointments = await Appointment.find(query)
      .populate("patientId", "firstName lastName email phone")
      .populate("dentistId", "fullName specialization firstName lastName name")
      .sort({ date: 1, time: 1 });

    // Attach a computed billing amount (sum of selected service prices) so
    // staff/admin queues show the correct total for multi-service appointments.
    try {
      const serviceNames = [
        ...new Set(
          allAppointments.flatMap((a) => {
            const list =
              Array.isArray(a.services) && a.services.length
                ? a.services
                : a.service
                  ? [a.service]
                  : [];
            return list;
          }).filter(Boolean),
        ),
      ];
      const services = serviceNames.length
        ? await DentalService.find({ name: { $in: serviceNames } })
            .select("name basePricePhp")
            .lean()
        : [];
      const priceByService = {};
      services.forEach((s) => {
        priceByService[s.name] = s.basePricePhp;
      });
      allAppointments.forEach((a) => {
        const list =
          Array.isArray(a.services) && a.services.length
            ? a.services
            : a.service
              ? [a.service]
              : [];
        const computed = list.reduce(
          (sum, n) => sum + Number(priceByService[n] ?? 0),
          0,
        );
        const finalAmount =
          a.amount !== null && a.amount !== undefined ? a.amount : computed;
        // Expose both `amount` (legacy staff UI) and `billing.amount`.
        a.amount = finalAmount;
        if (!a.billing) a.billing = {};
        a.billing.amount = finalAmount;
      });
    } catch (priceErr) {
      console.warn("⚠️ Failed to attach billing amounts:", priceErr.message);
    }

    // 👈 3. Return single object if requested for patient tracker
    if (patientId) {
      if (!allAppointments.length) return res.status(200).json(null);

      // Define priority so active/new appointments come BEFORE completed ones
      const statusPriority = {
        "in-treatment": 1,
        "checked-in": 2,
        Approved: 3,
        pending: 4,
        COMPLETED_PENDING_BILL: 5,
        completed: 6,
      };

      // Sort specifically for the tracker so the active one is always at index 0
      allAppointments.sort((a, b) => {
        const prioA = statusPriority[a.status] || 99;
        const prioB = statusPriority[b.status] || 99;
        return prioA - prioB;
      });

      const activeAppt = allAppointments[0];

      let doctorName = "Your Doctor";
      if (activeAppt.dentistId) {
        const d = activeAppt.dentistId;
        doctorName =
          d.fullName ||
          `Dr. ${d.firstName || ""} ${d.lastName || ""}`.trim() ||
          d.name ||
          doctorName;
      }

      return res.status(200).json({
        status: activeAppt.status,
        dentistName: doctorName,
      });
    }

    return res
      .status(200)
      .json({ success: true, appointments: allAppointments });
  } catch (error) {
    console.error("Error fetching board data:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error fetching board data" });
  }
};

// 6. Create Walk-In Appointment
export const createWalkInAppointment = async (req, res) => {
  try {
    // 🆕 ADDED: Extract dentistId from the incoming request
    const { patientName, treatmentName, clinicId, dentistId } = req.body;

    // 🆕 ADDED: Validate dentistId if provided
    let validDentistId = null;
    if (dentistId && mongoose.Types.ObjectId.isValid(dentistId)) {
      validDentistId = new mongoose.Types.ObjectId(dentistId);
    }

    const newWalkIn = await Appointment.create({
      patientName,
      treatmentName: treatmentName || "Walk-In Consult",
      clinicId,
      dentistId: validDentistId, // 🆕 ADDED: Save to DB
      isWalkIn: true,
      status: "checked-in", // Stays in the lobby
      time: "WALK-IN",
      service: "Walk-In Consult",
    });

    const ioInstance = global.io;
    if (ioInstance) {
      ioInstance.emit("pipeline-update", {
        message: `Walk-in patient ${patientName} checked into triage registry.`,
        appointmentId: newWalkIn._id,
      });
    }

    return res.status(201).json({ success: true, appointment: newWalkIn });
  } catch (error) {
    console.error("Walk-in creation error:", error);
    return res
      .status(500)
      .json({ success: false, message: "Server error handling walk-in." });
  }
};

// 7. Update Appointment Status
export const updateAppointmentStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status, dentistId, amount } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(422)
        .json({ success: false, message: "Malformed appointment ID format." });
    }

    const updatePayload = { status };
    if (amount !== undefined && amount !== null && amount !== "") {
      updatePayload.amount = Number(amount) || 0;
    }
    if (dentistId && mongoose.Types.ObjectId.isValid(dentistId)) {
      updatePayload.dentistId = String(dentistId);
    }

    const appointment = await Appointment.findByIdAndUpdate(id, updatePayload, {
      new: true,
    })
      .populate("patientId")
      .populate("dentistId");

    if (!appointment) {
      return res
        .status(404)
        .json({ success: false, message: "Appointment not found." });
    }

    if (status === "in-treatment") {
      const pName = appointment.patientId
        ? `${appointment.patientId.firstName || ""} ${appointment.patientId.lastName || ""}`.trim()
        : appointment.patientName || "Walk-In Patient";

      let targetClinicId = appointment.clinicId || req.user?.clinicId;
      let targetDentistId = appointment.dentistId || dentistId;

      if (!targetDentistId && req.user?.role === "dentist") {
        targetDentistId = req.user.id;
      }

      const validClinic = mongoose.Types.ObjectId.isValid(
        String(targetClinicId),
      )
        ? new mongoose.Types.ObjectId(String(targetClinicId))
        : null;

      const validDentist = mongoose.Types.ObjectId.isValid(
        String(targetDentistId),
      )
        ? new mongoose.Types.ObjectId(String(targetDentistId))
        : null;

      try {
        const serviceList =
          Array.isArray(appointment.services) && appointment.services.length
            ? appointment.services
            : appointment.service
              ? [appointment.service]
              : [];
        await Treatment.findOneAndUpdate(
          { appointmentId: appointment._id },
          {
            clinicId: validClinic,
            dentistId: validDentist,
            patientName: pName,
            procedureName:
              serviceList.join(" + ") ||
              appointment.treatmentName ||
              "General Consultation",
            status: "IN_CHAIR",
            createdAt: new Date(),
          },
          { upsert: true, new: true },
        );
      } catch (treatmentError) {
        console.error("⚠️ Treatment sync error:", treatmentError.message);
      }
    }

    const ioInstance = global.io;
    if (ioInstance) {
      // 1. (Existing) Tell the staff Kanban board to refresh
      ioInstance.emit("pipeline-update", {
        message: `Appointment status updated to ${appointment.status}.`,
        appointmentId: appointment._id,
      });

      if (appointment.patientId) {
        const patientRoomId = String(
          appointment.patientId._id || appointment.patientId,
        );

        let doctorName = "Your doctor";
        if (appointment.dentistId) {
          const fName = appointment.dentistId.firstName || "";
          const lName = appointment.dentistId.lastName || "";
          if (fName || lName) {
            doctorName = `Dr. ${fName} ${lName}`.trim();
          } else if (appointment.dentistId.name) {
            doctorName = appointment.dentistId.name; // Fallback if your schema uses 'name'
          }
        }

        // Send the payload strictly to this patient's device
        ioInstance.to(patientRoomId).emit("status_updated", {
          appointmentId: appointment._id,
          status: appointment.status,
          dentistName: doctorName,
        });
      }
    }

    return res.status(200).json({ success: true, appointment });

    return res.status(200).json({ success: true, appointment });
  } catch (error) {
    console.error("❌ Critical 500 Fault in updateAppointmentStatus:", error);
    return res.status(500).json({
      success: false,
      message: "Internal server data modification exception.",
    });
  }
};

// 8. Create Standard Appointment
export const createAppointment = async (req, res) => {
  try {
    const { date, time, service, services, patientId, clinicId } = req.body;
    const appointmentDateTime = new Date(`${date} ${time}`);
    const systemNow = new Date();

    if (appointmentDateTime < systemNow) {
      return res.status(400).json({
        success: false,
        message: "The selected date or time slot has already passed.",
      });
    }

    const rawList = Array.isArray(services) ? services : service ? [service] : [];
    const serviceList = [...new Set(rawList.map((s) => String(s).trim()).filter(Boolean))];
    if (!serviceList.length) {
      return res.status(400).json({ success: false, message: "At least one service is required." });
    }

    const newAppointment = await Appointment.create({
      clinicId,
      patientId,
      service: serviceList[0],
      services: serviceList,
      date,
      time,
      status: "Pending",
    });

    return res.status(201).json({ success: true, data: newAppointment });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

// 9. Settle Payment
export const settlePayment = async (req, res) => {
  try {
    const { appointmentId, finalAmount } = req.body;

    if (!appointmentId) {
      return res
        .status(400)
        .json({ success: false, message: "Missing appointment target ID." });
    }

    const updatedAppointment = await Appointment.findByIdAndUpdate(
      appointmentId,
      { $set: { status: "completed" } },
      { new: true },
    )
      .populate("patientId")
      .populate("dentistId"); // 👈 POPULATE so we can emit to the patient!

    if (!updatedAppointment) {
      return res.status(404).json({
        success: false,
        message: "Appointment record context not found.",
      });
    }

    let calculatedBilling = finalAmount;
    if (!calculatedBilling) {
      const existingTreatment = await Treatment.findOne({ appointmentId });
      if (existingTreatment && existingTreatment.billingAmount) {
        calculatedBilling = existingTreatment.billingAmount;
      } else {
        const serviceList =
          Array.isArray(updatedAppointment.services) && updatedAppointment.services.length
            ? updatedAppointment.services
            : updatedAppointment.service
              ? [updatedAppointment.service]
              : [];
        const matchedServices = serviceList.length
          ? await DentalService.find({ name: { $in: serviceList } }).select("basePricePhp").lean()
          : [];
        calculatedBilling = matchedServices.reduce(
          (sum, s) => sum + Number(s.basePricePhp || 0),
          0,
        );
      }
    }

    // Persist the collected amount on the appointment itself. The staff
    // receipt and the admin financial report both read this value, so walk-ins
    // (whose "Walk-In Consult" service has no price catalog entry) show the
    // actual payment instead of zero.
    const paidAmount = Number(calculatedBilling) || 0;
    await Appointment.findByIdAndUpdate(
      appointmentId,
      { $set: { amount: paidAmount } },
      { new: true },
    );
    updatedAppointment.amount = paidAmount;
    if (updatedAppointment.billing) {
      updatedAppointment.billing.amount = paidAmount;
    }

    const updatedTreatment = await Treatment.findOneAndUpdate(
      { appointmentId: appointmentId },
      {
        $set: {
          status: "DONE",
          billingAmount: Number(calculatedBilling),
        },
      },
      { new: true },
    );

    const ioInstance = global.io;
    if (ioInstance) {
      // 1. Tell staff board to update
      ioInstance.emit("pipeline-update", {
        message: `Appointment status updated to ${updatedAppointment.status}.`,
        appointmentId: updatedAppointment._id,
      });

      // 👇 2. NEW: Tell the Patient Dashboard to update live without refreshing!
      if (updatedAppointment.patientId) {
        const patientRoomId = String(
          updatedAppointment.patientId._id || updatedAppointment.patientId,
        );

        let doctorName = "Your doctor";
        if (updatedAppointment.dentistId) {
          const fName = updatedAppointment.dentistId.firstName || "";
          const lName = updatedAppointment.dentistId.lastName || "";
          if (fName || lName) {
            doctorName = `Dr. ${fName} ${lName}`.trim();
          } else if (updatedAppointment.dentistId.fullName) {
            doctorName = updatedAppointment.dentistId.fullName;
          }
        }

        ioInstance.to(patientRoomId).emit("status_updated", {
          appointmentId: updatedAppointment._id,
          status: "done", // Triggers "Payment Successful!"
          dentistName: doctorName,
        });
      }
    }

    return res.status(200).json({
      success: true,
      message: "Invoice settled cleanly.",
      appointment: updatedAppointment,
      treatment: updatedTreatment,
    });
  } catch (error) {
    console.error("🔥 SYSTEM TRANSACTION FAULT LOG:", error);
    return res.status(500).json({
      success: false,
      message: `Internal server billing engine exception: ${error.message}`,
    });
  }
};
function generateDynamicTimeSlots(startTimeStr, endTimeStr, intervalMinutes) {
  if (!startTimeStr || !endTimeStr || !intervalMinutes) return [];
  const slots = [];

  const [startHour, startMin] = startTimeStr.split(":").map(Number);
  const [endHour, endMin] = endTimeStr.split(":").map(Number);

  let currentMinutes = startHour * 60 + startMin;
  const endMinutes = endHour * 60 + endMin;

  while (currentMinutes + intervalMinutes <= endMinutes) {
    const hh = String(Math.floor(currentMinutes / 60)).padStart(2, "0");
    const mm = String(currentMinutes % 60).padStart(2, "0");

    slots.push(`${hh}:${mm}`);
    currentMinutes += intervalMinutes;
  }

  return slots;
}

export const getAvailableSlots = async (req, res) => {
  try {
    const { date, clinicId, dentistId } = req.query;

    if (!date || !clinicId) {
      return res.status(400).json({
        success: false,
        message: "Missing date or clinicId query parameter.",
      });
    }

    // 1. Fetch clinic configuration from DB
    const clinic = await Clinic.findById(clinicId);
    if (!clinic) {
      return res
        .status(404)
        .json({ success: false, message: "Clinic not found." });
    }

    // 2. Timezone-safe day of the week calculation
    const [year, month, day] = date.split("-").map(Number);
    const dateObj = new Date(year, month - 1, day); // Local midnight parsing
    const daysOfWeek = [
      "Sunday",
      "Monday",
      "Tuesday",
      "Wednesday",
      "Thursday",
      "Friday",
      "Saturday",
    ];
    const dayName = daysOfWeek[dateObj.getDay()];

    // 3. Find day-specific operating hours
    const daySchedule = clinic.operatingHours?.find(
      (h) => h.day.toLowerCase() === dayName.toLowerCase(),
    );

    // If day is closed or missing operating hours
    if (!daySchedule || daySchedule.isClosed) {
      return res.status(200).json({
        success: true,
        slots: [],
        bookedSlots: [],
        message: `Clinic is closed on ${dayName}s.`,
      });
    }

    // 4. Extract schedule params with fallback defaults
    const openTime = daySchedule.openTime || "09:00";
    const closeTime = daySchedule.closeTime || "17:00";
    const slotInterval = clinic.slotDurationMinutes || 30;

    // 5. Generate dynamic slots
    const generatedSlots = generateDynamicTimeSlots(
      openTime,
      closeTime,
      slotInterval,
    );

    // 6. Fetch booked appointments
    const query = {
      clinicId: new mongoose.Types.ObjectId(clinicId),
      date: { $regex: date, $options: "i" },
      status: { $nin: ["cancelled", "Declined"] },
    };

    // 🚀 STRICT FILTER: Only block times specifically assigned to this doctor.
    // (We removed the old logic that allowed null/unassigned appointments to block everyone)
    if (dentistId && mongoose.Types.ObjectId.isValid(dentistId)) {
      query.dentistId = new mongoose.Types.ObjectId(dentistId);
    }

    const existingAppointments = await Appointment.find(query);
    const bookedTimes = existingAppointments.map((appt) => appt.time);

    // 🆕 NEW: Compute which generated slots are still free
    const availableSlots = generatedSlots.filter(
      (slot) => !bookedTimes.includes(slot),
    );

    // 🆕 NEW: Flag that lets the calendar view immediately show
    // "Fully Booked" when this doctor has no free slots on this date.
    const fullyBooked =
      generatedSlots.length > 0 && availableSlots.length === 0;

    // 7. Return configured slots, booked times, and availability flags
    return res.status(200).json({
      success: true,
      slots: generatedSlots,
      bookedSlots: bookedTimes,
      availableSlots,
      fullyBooked,
      message: fullyBooked
        ? "This doctor is fully booked for the selected date."
        : undefined,
    });
  } catch (error) {
    console.error("❌ Error generating slots:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// ────────────────────────────────────────────────────────────
// PATIENT SELF-SERVICE: Reschedule / Cancel
// ────────────────────────────────────────────────────────────
// Resolves the authenticated patient's id from the token/user doc
// so ownership checks never trust unverified client inputs.
function resolveRequestingPatientId(user) {
  const id = user?._id || user?.id || user?.userId;
  if (!id || !mongoose.Types.ObjectId.isValid(String(id))) return null;
  return new mongoose.Types.ObjectId(String(id));
}

const CANCELLABLE_STATUSES = [
  "Pending",
  "Approved",
  "checked-in",
  "waiting",
  "in-treatment",
  "treatment",
];

// 12. Reschedule Appointment (Patient Self-Service)
export const rescheduleAppointment = async (req, res) => {
  try {
    const { id } = req.params;
    const { date, time, dentistId } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(422)
        .json({ success: false, message: "Malformed appointment ID format." });
    }

    if (!date || !time) {
      return res
        .status(400)
        .json({ success: false, message: "A new date and time are required." });
    }

    const patientId = resolveRequestingPatientId(req.user);
    if (!patientId) {
      return res
        .status(401)
        .json({ success: false, message: "Unable to verify patient identity." });
    }

    const appointment = await Appointment.findById(id);
    if (!appointment) {
      return res
        .status(404)
        .json({ success: false, message: "Appointment not found." });
    }

    if (
      String(appointment.patientId) !== String(patientId)
    ) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to reschedule this appointment.",
      });
    }

    const currentStatus = String(appointment.status || "").toLowerCase();
    if (["completed", "done", "cancelled", "missed"].includes(currentStatus)) {
      return res.status(400).json({
        success: false,
        message: "This appointment can no longer be rescheduled.",
      });
    }

    const updatePayload = {
      date,
      time,
      status: "Pending",
      notes: appointment.notes
        ? `${appointment.notes} · Rescheduled to ${date} at ${time}`
        : `Rescheduled to ${date} at ${time}`,
    };
    if (
      dentistId &&
      mongoose.Types.ObjectId.isValid(String(dentistId))
    ) {
      updatePayload.dentistId = new mongoose.Types.ObjectId(String(dentistId));
    }

    const updated = await Appointment.findByIdAndUpdate(id, updatePayload, {
      new: true,
      runValidators: true,
    })
      .populate("clinicId", "name slug address phone")
      .populate("dentistId", "fullName specialization role");

    const ioInstance = global.io;
    if (ioInstance) {
      ioInstance.emit("pipeline-update", {
        message: `Appointment ${id} was rescheduled by the patient.`,
        appointmentId: id,
        rescheduled: true,
      });
      ioInstance.to(String(patientId)).emit("status_updated", {
        appointmentId: id,
        status: "Pending",
        rescheduled: true,
        date,
        time,
      });
    }

    return res.status(200).json({ success: true, data: updated });
  } catch (error) {
    console.error("❌ rescheduleAppointment Error:", error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// 13. Cancel Appointment (Patient Self-Service)
export const cancelAppointment = async (req, res) => {
  try {
    const { id } = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(422)
        .json({ success: false, message: "Malformed appointment ID format." });
    }

    const patientId = resolveRequestingPatientId(req.user);
    if (!patientId) {
      return res
        .status(401)
        .json({ success: false, message: "Unable to verify patient identity." });
    }

    const appointment = await Appointment.findById(id);
    if (!appointment) {
      return res
        .status(404)
        .json({ success: false, message: "Appointment not found." });
    }

    if (String(appointment.patientId) !== String(patientId)) {
      return res.status(403).json({
        success: false,
        message: "You are not authorized to cancel this appointment.",
      });
    }

    const currentStatus = String(appointment.status || "").toLowerCase();
    if (["completed", "done", "cancelled", "missed"].includes(currentStatus)) {
      return res.status(400).json({
        success: false,
        message: "This appointment has already been finalized and cannot be cancelled.",
      });
    }

    const updated = await Appointment.findByIdAndUpdate(
      id,
      { status: "cancelled" },
      { new: true, runValidators: true },
    )
      .populate("clinicId", "name slug address phone")
      .populate("dentistId", "fullName specialization role");

    const ioInstance = global.io;
    if (ioInstance) {
      ioInstance.emit("pipeline-update", {
        message: `Appointment ${id} was cancelled by the patient.`,
        appointmentId: id,
        cancelled: true,
      });
      ioInstance.to(String(patientId)).emit("status_updated", {
        appointmentId: id,
        status: "cancelled",
        cancelled: true,
      });
    }

    return res.status(200).json({ success: true, data: updated });
  } catch (error) {
    console.error("❌ cancelAppointment Error:", error.message);
    return res.status(500).json({ success: false, message: error.message });
  }
};
