const bcrypt = require('bcryptjs');
const Tournament = require('../models/Tournament');
const Team = require('../models/Team');
const SportCategory = require('../models/SportCategory');
const User = require('../models/User');
const { formatDate, formatDateTime } = require('../utils/dateFormatter');

// Helper: Escape special regex characters for safe case-insensitive matching
const escapeRegex = (str = '') => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Helper: Detect if another non-cancelled tournament already booked the same ground, same sport, and overlapping dates
const findGroundBookingConflict = async ({
  sportCategory,
  venueId,
  venueName,
  district,
  startDate,
  endDate,
  excludeTournamentId = null,
}) => {
  const reqStart = new Date(startDate);
  reqStart.setUTCHours(0, 0, 0, 0);
  const reqEnd = new Date(endDate);
  reqEnd.setUTCHours(23, 59, 59, 999);

  const groundOrConditions = [];
  if (venueId && venueId !== 'OTHER') {
    groundOrConditions.push({ venueId });
  }
  if (venueName && venueName.trim()) {
    const nameMatch = {
      venueName: new RegExp(`^${escapeRegex(venueName.trim())}$`, 'i'),
    };
    if (district && district.trim()) {
      nameMatch.district = new RegExp(`^${escapeRegex(district.trim())}$`, 'i');
    }
    groundOrConditions.push(nameMatch);
  }

  if (groundOrConditions.length === 0) return null;

  const query = {
    status: { $ne: 'CANCELLED' },
    sportCategory: String(sportCategory).toUpperCase().trim(),
    startDate: { $lte: reqEnd },
    endDate: { $gte: reqStart },
    $or: groundOrConditions,
  };

  if (excludeTournamentId) {
    query._id = { $ne: excludeTournamentId };
  }

  return Tournament.findOne(query).populate('organizerId', 'name organizationName');
};

// ================= ORGANIZER ENDPOINTS ================= //

// @desc Create a new tournament
// @route POST /api/tournaments
exports.createTournament = async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user || user.role !== 'ORGANIZER' || user.approvalStatus !== 'APPROVED') {
      return res.status(403).json({
        message: 'Only approved organizers can create tournaments. Please check your account status.',
      });
    }

    const {
      title,
      description,
      sportCategory,
      district,
      venueId,
      venueName,
      startDate,
      endDate,
      registrationDeadline,
      maxTeams,
      format,
      rules,
      bannerUrl,
    } = req.body;

    if (new Date(registrationDeadline) > new Date(startDate)) {
      return res.status(400).json({ message: 'Registration deadline cannot be after the tournament start date' });
    }

    if (new Date(startDate) > new Date(endDate)) {
      return res.status(400).json({ message: 'Start date cannot be after end date' });
    }

    // Check ground booking conflict: same sport + same ground + overlapping dates
    const conflict = await findGroundBookingConflict({
      sportCategory,
      venueId,
      venueName,
      district,
      startDate,
      endDate,
    });

    if (conflict) {
      return res.status(409).json({
        message: 'Ground is already booked for this sport on the selected dates. Please change the date of the tournament.',
        conflict: {
          tournamentId: conflict._id,
          title: conflict.title,
          sportCategory: conflict.sportCategory,
          venueName: conflict.venueName,
          district: conflict.district,
          formattedStartDate: formatDate(conflict.startDate),
          formattedEndDate: formatDate(conflict.endDate),
          organizerName: conflict.organizerId?.organizationName || conflict.organizerId?.name || 'Another Organizer',
        },
      });
    }

    const tournament = await Tournament.create({
      title,
      description,
      organizerId: req.user.id,
      sportCategory: sportCategory.toUpperCase(),
      district,
      venueId: (venueId && venueId !== 'OTHER') ? venueId : null,
      venueName,
      startDate,
      endDate,
      registrationDeadline,
      maxTeams: Number(maxTeams) || 16,
      format: format || 'KNOCKOUT',
      rules: rules || '',
      bannerUrl: bannerUrl || '',
      status: 'REGISTRATION_OPEN',
      registeredTeams: [],
    });

    res.status(201).json({ message: 'Tournament created successfully', tournament });
  } catch (err) {
    res.status(500).json({ message: 'Failed to create tournament', error: err.message });
  }
};

// @desc Get tournaments organized by logged in organizer
// @route GET /api/tournaments/organizer/my-tournaments
exports.getMyOrganizedTournaments = async (req, res) => {
  try {
    const now = new Date();
    // Auto-update status for tournaments whose deadline has passed
    await Tournament.updateMany(
      {
        organizerId: req.user.id,
        status: 'REGISTRATION_OPEN',
        registrationDeadline: { $lt: now },
      },
      { $set: { status: 'REGISTRATION_CLOSED' } }
    );

    const tournaments = await Tournament.find({ organizerId: req.user.id })
      .populate('registeredTeams.teamId', 'name sport logoUrl district players')
      .populate('registeredTeams.appliedBy', 'name email phone')
      .sort({ createdAt: -1 });

    const formatted = tournaments.map((t) => {
      const isDeadlinePassed = new Date() > new Date(t.registrationDeadline);
      const approvedCount = t.registeredTeams?.filter((r) => r.status === 'APPROVED').length || 0;
      const isSlotsFull = approvedCount >= t.maxTeams;
      let effectiveStatus = t.status;
      if (effectiveStatus === 'REGISTRATION_OPEN' && (isDeadlinePassed || isSlotsFull)) {
        effectiveStatus = 'REGISTRATION_CLOSED';
      }

      const tObj = t.toObject ? t.toObject() : t;
      return {
        ...tObj,
        status: effectiveStatus,
        isDeadlinePassed,
        isSlotsFull,
        formattedStartDate: formatDate(t.startDate),
        formattedEndDate: formatDate(t.endDate),
        formattedRegistrationDeadline: formatDate(t.registrationDeadline),
      };
    });

    res.json(formatted);
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch your tournaments', error: err.message });
  }
};

// @desc Get registrations for a tournament (with full team rosters)
// @route GET /api/tournaments/:id/registrations
exports.getTournamentRegistrations = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.id)
      .populate({
        path: 'registeredTeams.teamId',
        populate: { path: 'captainId', select: 'name email phone district' },
      })
      .populate('registeredTeams.appliedBy', 'name email phone');

    if (!tournament) {
      return res.status(404).json({ message: 'Tournament not found' });
    }

    // Only allow the organizer of this tournament or an Admin to view full registrations
    if (tournament.organizerId.toString() !== req.user.id && req.user.role !== 'ADMIN') {
      return res.status(403).json({ message: 'Not authorized to view registrations for this tournament' });
    }

    const isDeadlinePassed = new Date() > new Date(tournament.registrationDeadline);
    const approvedCount = tournament.registeredTeams.filter((r) => r.status === 'APPROVED').length;
    const isSlotsFull = approvedCount >= tournament.maxTeams;
    let effectiveStatus = tournament.status;
    if (effectiveStatus === 'REGISTRATION_OPEN' && (isDeadlinePassed || isSlotsFull)) {
      effectiveStatus = 'REGISTRATION_CLOSED';
    }

    res.json({
      tournamentId: tournament._id,
      title: tournament.title,
      sportCategory: tournament.sportCategory,
      maxTeams: tournament.maxTeams,
      status: effectiveStatus,
      isDeadlinePassed,
      isSlotsFull,
      startDate: tournament.startDate,
      endDate: tournament.endDate,
      registrationDeadline: tournament.registrationDeadline,
      formattedStartDate: formatDate(tournament.startDate),
      formattedEndDate: formatDate(tournament.endDate),
      formattedRegistrationDeadline: formatDate(tournament.registrationDeadline),
      approvedCount,
      registeredTeams: tournament.registeredTeams.map((r) => {
        const rObj = r.toObject ? r.toObject() : r;
        return {
          ...rObj,
          formattedAppliedAt: formatDateTime(r.appliedAt),
        };
      }),
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch registrations', error: err.message });
  }
};

// @desc Approve or Reject a participating team registration
// @route PUT /api/tournaments/:id/registrations/:teamId
exports.updateTeamRegistrationStatus = async (req, res) => {
  try {
    const { status, rejectionReason } = req.body;
    if (!['APPROVED', 'REJECTED', 'PENDING'].includes(status)) {
      return res.status(400).json({ message: 'Invalid status. Must be APPROVED, REJECTED, or PENDING' });
    }

    const tournament = await Tournament.findById(req.params.id);
    if (!tournament) {
      return res.status(404).json({ message: 'Tournament not found' });
    }

    if (tournament.organizerId.toString() !== req.user.id && req.user.role !== 'ADMIN') {
      return res.status(403).json({ message: 'Not authorized to manage this tournament' });
    }

    const registration = tournament.registeredTeams.find(
      (r) => r.teamId.toString() === req.params.teamId
    );

    if (!registration) {
      return res.status(404).json({ message: 'Team registration not found in this tournament' });
    }

    // If approving, verify slot capacity
    if (status === 'APPROVED' && registration.status !== 'APPROVED') {
      const currentApprovedCount = tournament.registeredTeams.filter((r) => r.status === 'APPROVED').length;
      if (currentApprovedCount >= tournament.maxTeams) {
        return res.status(400).json({
          message: `Tournament team limit of ${tournament.maxTeams} teams has already been reached`,
        });
      }
    }

    registration.status = status;
    if (rejectionReason !== undefined) {
      registration.rejectionReason = rejectionReason;
    }

    await tournament.save();

    res.json({
      message: `Team registration ${status.toLowerCase()} successfully`,
      tournament,
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to update registration status', error: err.message });
  }
};

// @desc Update tournament status (e.g. REGISTRATION_OPEN, REGISTRATION_CLOSED, ONGOING, COMPLETED, CANCELLED)
// @route PUT /api/tournaments/:id/status
exports.updateTournamentStatus = async (req, res) => {
  try {
    const { status } = req.body;
    const validStatuses = ['REGISTRATION_OPEN', 'REGISTRATION_CLOSED', 'ONGOING', 'COMPLETED', 'CANCELLED'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ message: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
    }

    const tournament = await Tournament.findById(req.params.id);
    if (!tournament) {
      return res.status(404).json({ message: 'Tournament not found' });
    }

    if (tournament.organizerId.toString() !== req.user.id && req.user.role !== 'ADMIN') {
      return res.status(403).json({ message: 'Not authorized to manage this tournament' });
    }

    if (status === 'REGISTRATION_OPEN' && new Date() > new Date(tournament.registrationDeadline)) {
      return res.status(400).json({
        message: 'Cannot open registration: the registration deadline has already passed',
      });
    }

    tournament.status = status;
    await tournament.save();

    res.json({ message: `Tournament status updated to ${status.replace('_', ' ')}`, tournament });
  } catch (err) {
    res.status(500).json({ message: 'Failed to update tournament status', error: err.message });
  }
};

// ================= TEAM CAPTAIN ENDPOINTS ================= //

// @desc Apply / Register a team squad for a tournament
// @route POST /api/tournaments/:id/apply
exports.applyForTournament = async (req, res) => {
  try {
    const { teamId, notes } = req.body;
    if (!teamId) {
      return res.status(400).json({ message: 'Team selection is required' });
    }

    const tournament = await Tournament.findById(req.params.id);
    if (!tournament) {
      return res.status(404).json({ message: 'Tournament not found' });
    }

    const now = new Date();
    if (new Date(tournament.registrationDeadline) < now) {
      if (tournament.status === 'REGISTRATION_OPEN') {
        tournament.status = 'REGISTRATION_CLOSED';
        await tournament.save();
      }
      return res.status(400).json({ message: 'Registration is closed: the registration deadline has passed' });
    }

    if (tournament.status !== 'REGISTRATION_OPEN') {
      return res.status(400).json({ message: `Tournament registration is closed (${tournament.status.replace('_', ' ')})` });
    }

    const approvedCount = tournament.registeredTeams.filter((r) => r.status === 'APPROVED').length;
    if (approvedCount >= tournament.maxTeams) {
      return res.status(400).json({ message: 'Tournament registration is closed: team capacity has been reached' });
    }

    const team = await Team.findById(teamId);
    if (!team) {
      return res.status(404).json({ message: 'Selected team not found' });
    }

    // Verify captain ownership
    if (team.captainId.toString() !== req.user.id) {
      return res.status(403).json({ message: 'You can only register teams you captain' });
    }

    // Verify sport category matches
    if (team.sport.toUpperCase() !== tournament.sportCategory.toUpperCase()) {
      return res.status(400).json({
        message: `Sport category mismatch. Team is for ${team.sport} but tournament is for ${tournament.sportCategory}`,
      });
    }

    // Verify minimum squad requirements
    const sportCat = await SportCategory.findOne({ code: tournament.sportCategory.toUpperCase() });
    const minRequired = sportCat ? sportCat.minSquadSize : 1;
    if (team.players.length < minRequired) {
      return res.status(400).json({
        message: `Your team must have at least ${minRequired} players registered to enter this tournament (Current: ${team.players.length})`,
      });
    }

    // Check if team is already applied
    const alreadyApplied = tournament.registeredTeams.some(
      (r) => r.teamId.toString() === team._id.toString()
    );

    if (alreadyApplied) {
      return res.status(400).json({ message: 'This team has already registered for this tournament' });
    }

    // Register team
    tournament.registeredTeams.push({
      teamId: team._id,
      appliedBy: req.user.id,
      status: 'PENDING',
      appliedAt: new Date(),
      rejectionReason: '',
    });

    await tournament.save();

    res.status(201).json({
      message: 'Tournament registration submitted successfully! Awaiting Organizer review.',
      tournamentTitle: tournament.title,
      status: 'PENDING',
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to apply for tournament', error: err.message });
  }
};

// @desc Get all tournament applications for the logged-in captain
// @route GET /api/tournaments/captain/my-applications
exports.getMyApplications = async (req, res) => {
  try {
    const tournaments = await Tournament.find({
      'registeredTeams.appliedBy': req.user.id,
    })
      .populate('organizerId', 'name email phone organizationName')
      .populate('registeredTeams.teamId', 'name sport district logoUrl players')
      .sort({ createdAt: -1 });

    const applications = [];

    tournaments.forEach((t) => {
      const myRegs = t.registeredTeams.filter(
        (r) => r.appliedBy.toString() === req.user.id
      );

      myRegs.forEach((r) => {
        applications.push({
          tournamentId: t._id,
          tournamentTitle: t.title,
          sportCategory: t.sportCategory,
          district: t.district,
          venueName: t.venueName,
          startDate: t.startDate,
          endDate: t.endDate,
          registrationDeadline: t.registrationDeadline,
          formattedStartDate: formatDate(t.startDate),
          formattedEndDate: formatDate(t.endDate),
          formattedRegistrationDeadline: formatDate(t.registrationDeadline),
          organizer: t.organizerId,
          team: r.teamId,
          status: r.status,
          appliedAt: r.appliedAt,
          formattedAppliedAt: formatDateTime(r.appliedAt),
          rejectionReason: r.rejectionReason,
        });
      });
    });

    res.json(applications);
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch your applications', error: err.message });
  }
};

// ================= PUBLIC / GENERAL ENDPOINTS ================= //

// @desc Get all open or upcoming tournaments
// @route GET /api/tournaments
exports.getTournaments = async (req, res) => {
  try {
    const { sport, district, status } = req.query;
    const filter = {};

    if (sport) filter.sportCategory = sport.toUpperCase();
    if (district) filter.district = new RegExp(district, 'i');
    if (status) {
      filter.status = status;
    }

    const now = new Date();
    // Auto-update status for tournaments whose deadline has passed
    await Tournament.updateMany(
      {
        status: 'REGISTRATION_OPEN',
        registrationDeadline: { $lt: now },
      },
      { $set: { status: 'REGISTRATION_CLOSED' } }
    );

    const tournaments = await Tournament.find(filter)
      .populate('organizerId', 'name organizationName')
      .populate('registeredTeams.teamId', 'name logoUrl')
      .sort({ startDate: 1 });

    // Format response to include registered / approved counts & DD-MM-YYYY dates
    const data = tournaments.map((t) => {
      const approvedTeams = t.registeredTeams.filter((r) => r.status === 'APPROVED');
      const isDeadlinePassed = new Date() > new Date(t.registrationDeadline);
      const isSlotsFull = approvedTeams.length >= t.maxTeams;

      let effectiveStatus = t.status;
      if (effectiveStatus === 'REGISTRATION_OPEN' && (isDeadlinePassed || isSlotsFull)) {
        effectiveStatus = 'REGISTRATION_CLOSED';
      }

      return {
        _id: t._id,
        title: t.title,
        description: t.description,
        sportCategory: t.sportCategory,
        district: t.district,
        venueName: t.venueName,
        startDate: t.startDate,
        endDate: t.endDate,
        registrationDeadline: t.registrationDeadline,
        formattedStartDate: formatDate(t.startDate),
        formattedEndDate: formatDate(t.endDate),
        formattedRegistrationDeadline: formatDate(t.registrationDeadline),
        maxTeams: t.maxTeams,
        format: t.format,
        rules: t.rules,
        bannerUrl: t.bannerUrl,
        status: effectiveStatus,
        organizer: t.organizerId,
        approvedTeamsCount: approvedTeams.length,
        totalRegisteredCount: t.registeredTeams.length,
        isDeadlinePassed,
        isSlotsFull,
        isRegistrationOpen:
          effectiveStatus === 'REGISTRATION_OPEN' &&
          !isDeadlinePassed &&
          !isSlotsFull,
      };
    });

    // Sort tournaments: Open registrations ALWAYS on top, then by earliest registration deadline
    data.sort((a, b) => {
      // 1. Open registration tournaments on top
      if (a.isRegistrationOpen && !b.isRegistrationOpen) return -1;
      if (!a.isRegistrationOpen && b.isRegistrationOpen) return 1;

      // 2. If both are open, prioritize by earliest registration deadline
      if (a.isRegistrationOpen && b.isRegistrationOpen) {
        return new Date(a.registrationDeadline || a.startDate) - new Date(b.registrationDeadline || b.startDate);
      }

      // 3. For closed tournaments, sort by newest start date
      return new Date(b.startDate || 0) - new Date(a.startDate || 0);
    });

    res.json(data);
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch tournaments', error: err.message });
  }
};

// @desc Get single tournament details
// @route GET /api/tournaments/:id
exports.getTournamentById = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.id)
      .populate('organizerId', 'name email phone organizationName')
      .populate('registeredTeams.teamId', 'name sport district logoUrl players');

    if (!tournament) {
      return res.status(404).json({ message: 'Tournament not found' });
    }

    const tObj = tournament.toObject ? tournament.toObject() : tournament;
    const isDeadlinePassed = new Date() > new Date(tournament.registrationDeadline);
    const approvedCount = tournament.registeredTeams.filter((r) => r.status === 'APPROVED').length;
    const isSlotsFull = approvedCount >= tournament.maxTeams;

    let effectiveStatus = tournament.status;
    if (effectiveStatus === 'REGISTRATION_OPEN' && (isDeadlinePassed || isSlotsFull)) {
      effectiveStatus = 'REGISTRATION_CLOSED';
    }

    res.json({
      ...tObj,
      status: effectiveStatus,
      isDeadlinePassed,
      isSlotsFull,
      formattedStartDate: formatDate(tournament.startDate),
      formattedEndDate: formatDate(tournament.endDate),
      formattedRegistrationDeadline: formatDate(tournament.registrationDeadline),
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch tournament', error: err.message });
  }
};

// ================= FIELD SCORER MANAGEMENT ================= //

// @desc Create a new Field Scorer account directly by Organizer
// @route POST /api/tournaments/organizer/scorers
exports.createFieldScorer = async (req, res) => {
  try {
    const { name, email, phone, password } = req.body;

    if (!name || !email || !phone || !password) {
      return res.status(400).json({ message: 'Name, email, phone, and password are required' });
    }

    const existingUser = await User.findOne({ email: email.toLowerCase().trim() });
    if (existingUser) {
      return res.status(400).json({ message: 'A user with this email address already exists' });
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    const organizer = await User.findById(req.user.id);
    const scorer = await User.create({
      name: name.trim(),
      email: email.toLowerCase().trim(),
      phone: phone.trim(),
      password: hashedPassword,
      role: 'SCORER',
      district: organizer?.district || 'Gujarat',
      approvalStatus: 'APPROVED',
      isActive: true,
      createdBy: req.user.id,
    });

    res.status(201).json({
      message: `Field Scorer ${scorer.name} created successfully`,
      scorer: {
        _id: scorer._id,
        name: scorer.name,
        email: scorer.email,
        phone: scorer.phone,
        role: scorer.role,
        district: scorer.district,
        createdAt: scorer.createdAt,
      },
      temporaryPassword: password,
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to create field scorer', error: err.message });
  }
};

// @desc Get all Field Scorers created by or available to this Organizer
// @route GET /api/tournaments/organizer/scorers
exports.getOrganizerScorers = async (req, res) => {
  try {
    const scorers = await User.find({
      role: 'SCORER',
      $or: [{ createdBy: req.user.id }, { createdBy: null }],
    })
      .select('-password')
      .sort({ createdAt: -1 });

    res.json(scorers);
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch field scorers', error: err.message });
  }
};

// @desc Update tournament dates (startDate, endDate, registrationDeadline) with ground booking conflict validation
// @route PUT /api/tournaments/:id/dates
exports.updateTournamentDates = async (req, res) => {
  try {
    const tournament = await Tournament.findById(req.params.id);
    if (!tournament) {
      return res.status(404).json({ message: 'Tournament not found' });
    }

    if (tournament.organizerId.toString() !== req.user.id && req.user.role !== 'ADMIN') {
      return res.status(403).json({ message: 'Not authorized to edit dates for this tournament' });
    }

    const { startDate, endDate, registrationDeadline } = req.body;
    const nextStart = startDate || tournament.startDate;
    const nextEnd = endDate || tournament.endDate;
    const nextDeadline = registrationDeadline || tournament.registrationDeadline;

    if (new Date(nextDeadline) > new Date(nextStart)) {
      return res.status(400).json({ message: 'Registration deadline cannot be after the tournament start date' });
    }

    if (new Date(nextStart) > new Date(nextEnd)) {
      return res.status(400).json({ message: 'Start date cannot be after end date' });
    }

    const conflict = await findGroundBookingConflict({
      sportCategory: tournament.sportCategory,
      venueId: tournament.venueId,
      venueName: tournament.venueName,
      district: tournament.district,
      startDate: nextStart,
      endDate: nextEnd,
      excludeTournamentId: tournament._id,
    });

    if (conflict) {
      return res.status(409).json({
        message: 'Ground is already booked for this sport on the selected dates. Please change the date of the tournament.',
        conflict: {
          tournamentId: conflict._id,
          title: conflict.title,
          sportCategory: conflict.sportCategory,
          venueName: conflict.venueName,
          district: conflict.district,
          formattedStartDate: formatDate(conflict.startDate),
          formattedEndDate: formatDate(conflict.endDate),
          organizerName: conflict.organizerId?.organizationName || conflict.organizerId?.name || 'Another Organizer',
        },
      });
    }

    tournament.startDate = nextStart;
    tournament.endDate = nextEnd;
    tournament.registrationDeadline = nextDeadline;
    await tournament.save();

    res.json({
      message: 'Tournament dates updated successfully',
      tournament,
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to update tournament dates', error: err.message });
  }
};
