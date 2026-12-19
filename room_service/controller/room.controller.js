import Room from "../model/room.model.js";
import bcrypt from "bcrypt";
import axios from "axios";
import { redisPub } from "../lib/redis.js";

const YOUTUBE_ID_REGEX = /^[a-zA-Z0-9_-]{11}$/;

const extractYouTubeVideoId = (input) => {
    if (!input || typeof input !== "string") return null;
    const trimmed = input.trim();
    if (YOUTUBE_ID_REGEX.test(trimmed)) return trimmed;

    try {
        const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
        const url = new URL(normalized);
        const host = url.hostname.replace(/^www\./i, "").toLowerCase();

        let candidate = null;
        if (host === "youtu.be") {
            candidate = url.pathname.split("/").filter(Boolean)[0] || null;
        } else if (
            host === "youtube.com" ||
            host === "m.youtube.com" ||
            host === "music.youtube.com" ||
            host === "youtube-nocookie.com"
        ) {
            if (url.pathname === "/watch") {
                candidate = url.searchParams.get("v");
            } else {
                const match = url.pathname.match(/^\/(?:embed|shorts|live|v)\/([a-zA-Z0-9_-]{11})/);
                candidate = match ? match[1] : null;
            }
        }

        return candidate && YOUTUBE_ID_REGEX.test(candidate) ? candidate : null;
    } catch {
        return null;
    }
};

export const createRoom = async (req, res) => {
    try {
        const {
            room_name,
            is_private,
            media_id,
            password,
            source_type,
            youtube_video_id,
            youtube_url,
            youtube_title,
        } = req.body;

        const host_id = req.headers['x-user-id'];

        if (!host_id) {
            return res.status(401).json({
                status: "fail",
                message: "Unauthorized",
            });
        }

        if (!room_name) {
            return res.status(400).json({
                status: "fail",
                message: "Room name is required",
            });
        }

        const resolvedSourceType = source_type === "youtube" ? "youtube" : "catalog";
        let resolvedYouTubeId = "";
        let resolvedYouTubeTitle = "";

        if (resolvedSourceType === "youtube") {
            const extracted = extractYouTubeVideoId(youtube_video_id || youtube_url);
            if (!extracted) {
                return res.status(400).json({
                    status: "fail",
                    message: "A valid YouTube URL or video ID is required for YouTube watch parties",
                });
            }
            resolvedYouTubeId = extracted;
            resolvedYouTubeTitle = typeof youtube_title === "string" ? youtube_title.trim().slice(0, 160) : "";
        }

        let hashedPassword = undefined;

        if (is_private) {
            if (!password || password.trim() === "") {
                return res.status(400).json({
                    status: "fail",
                    message: "Password is required for private rooms",
                });
            }
            const salt = await bcrypt.genSalt(10);
            hashedPassword = await bcrypt.hash(password, salt);
        }

        const room = new Room({
            room_name,
            is_private: is_private || false,
            host_id,
            media_id: resolvedSourceType === "catalog" ? media_id : undefined,
            source_type: resolvedSourceType,
            youtube_video_id: resolvedYouTubeId,
            youtube_title: resolvedYouTubeTitle,
            password: hashedPassword,
            participants: [host_id],
            expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
        });

        const savedRoom = await room.save();

        if (!savedRoom) {
            return res.status(500).json({
                status: "error",
                message: "Failed to save the room",
            });
        }

        return res.status(201).json({
            status: "success",
            message: "Room created successfully",
            data: {
                roomId: savedRoom._id,
            }
        });

    } catch (error) {
        console.error("Error in createRoom controller --> ", error.message);
        return res.status(500).json({
            status: "error",
            message: "Internal server error",
        });
    }
}

export const getRoomById = async (req, res) => {
    try {
        const { roomId } = req.body;
        const userId = req.headers['x-user-id'];

        if (!userId) {
            return res.status(401).json({
                status: "fail",
                message: "Unauthorized",
            });
        }

        if (!roomId) {
            return res.status(400).json({
                status: "fail",
                message: "Room Id is required",
            });
        }

        const roomDoc = await Room.findById(roomId);

        if (!roomDoc) {
            return res.status(404).json({
                status: "fail",
                message: "Room not found",
            });
        }

        // 1. If it's a private room and the user is NOT a participant (and not the host)
        const isParticipant = roomDoc.participants.includes(userId);
        const isHost = roomDoc.host_id.toString() === userId.toString();

        if (roomDoc.is_private && !isParticipant && !isHost) {
            return res.status(403).json({
                status: "fail",
                message: "Password required",
                is_private: true
            });
        }

        // 2. If it's a public room and the user is not a participant, automatically join them
        if (!roomDoc.is_private && !isParticipant) {
            roomDoc.participants.push(userId);
            await roomDoc.save();
        }

        const room = roomDoc.toObject();

        // 3. Fetch participants full details
        if (room.participants && room.participants.length > 0) {
            try {
                const participantsDetails = await axios.post('http://auth_service:3000/users/batch', {
                    userIds: room.participants
                });
                room.participants = participantsDetails.data.data;
            } catch (error) {
                console.error("Error fetching participants details:", error);
                room.participants = [];
            }
        }

        return res.status(200).json({
            status: "success",
            message: "Room fetched successfully",
            data: {
                room,
                is_owner: isHost
            }
        });

    } catch (error) {
        console.error("Error in getRoomById controller --> ", error.message);
        return res.status(500).json({
            status: "error",
            message: "Internal server error",
        });
    }
}

export const joinRoom = async (req, res) => {
    try {
        const { roomId, password } = req.body;
        const userId = req.headers['x-user-id'];

        if (!userId) {
            return res.status(401).json({
                status: "fail",
                message: "Unauthorized",
            });
        }

        if (!roomId) {
            return res.status(400).json({
                status: "fail",
                message: "Room Id is required",
            });
        }

        const room = await Room.findById(roomId);

        if (!room) {
            return res.status(404).json({
                status: "fail",
                message: "Room not found",
            });
        }

        // Check if user is already participant/host
        const isParticipant = room.participants.includes(userId);
        const isHost = room.host_id.toString() === userId.toString();

        if (isParticipant || isHost) {
            return res.status(200).json({
                status: "success",
                message: "Already in the room",
            });
        }

        // Check password if private
        if (room.is_private) {
            if (!password) {
                return res.status(400).json({
                    status: "fail",
                    message: "Password is required for private rooms",
                });
            }

            const isMatch = await bcrypt.compare(password, room.password);
            if (!isMatch) {
                return res.status(401).json({
                    status: "fail",
                    message: "Incorrect password",
                });
            }
        }

        // Add user to participants list
        room.participants.push(userId);
        await room.save();

        return res.status(200).json({
            status: "success",
            message: "Successfully joined the room",
        });

    } catch (error) {
        console.error("Error in joinRoom controller --> ", error.message);
        return res.status(500).json({
            status: "error",
            message: "Internal server error",
        });
    }
}

export const closeRoom = async (req, res) => {
    try {
        const { roomId } = req.body;
        const host_id = req.headers['x-user-id'];

        if (!host_id) {
            return res.status(401).json({
                status: "fail",
                message: "Unauthorized",
            });
        }

        if (!roomId) {
            return res.status(400).json({
                status: "fail",
                message: "Room Id is required",
            });
        }

        const room = await Room.findById(roomId);

        if (!room) {
            return res.status(404).json({
                status: "fail",
                message: "Room not found",
            });
        }

        // Verify that the caller is indeed the host
        if (room.host_id.toString() !== host_id.toString()) {
            return res.status(403).json({
                status: "fail",
                message: "Only the host can close the watch party",
            });
        }

        // Step 1:
        //   a) Tell realtime_service to broadcast "room_closed" to all sockets in the room
        //   b) Tell chat_service to delete the room's messages from MongoDB
        // Both services are decoupled — they subscribe to these Valkey channels independently.
        try {
            await Promise.all([
                // Triggers realtime_service → broadcasts "room_closed" socket event + kicks sockets
                redisPub.publish("realtime:room:events", JSON.stringify({
                    event: "room_closed",
                    roomId,
                })),
                // Triggers chat_service → deletes messages from MongoDB
                redisPub.publish("realtime:chat:delete", JSON.stringify({ roomId })),
            ]);
        } catch (pubError) {
            console.error("[room] Error publishing room close events to Valkey:", pubError.message);
        }

        // Step 2: Delete the room completely from DB
        await Room.findByIdAndDelete(roomId);

        return res.status(200).json({
            status: "success",
            message: "Room and all associated chats closed and deleted successfully",
        });

    } catch (error) {
        console.error("Error in closeRoom controller --> ", error.message);
        return res.status(500).json({
            status: "error",
            message: "Internal server error",
        });
    }
};

export const updateRoomVideo = async (req, res) => {
    try {
        const { roomId, youtube_video_id, youtube_url, youtube_title } = req.body;
        const host_id = req.headers['x-user-id'];

        if (!host_id) {
            return res.status(401).json({
                status: "fail",
                message: "Unauthorized",
            });
        }

        if (!roomId) {
            return res.status(400).json({
                status: "fail",
                message: "Room Id is required",
            });
        }

        const extractedId = extractYouTubeVideoId(youtube_video_id || youtube_url);
        if (!extractedId) {
            return res.status(400).json({
                status: "fail",
                message: "Please provide a valid YouTube URL or video ID",
            });
        }

        const room = await Room.findById(roomId);
        if (!room) {
            return res.status(404).json({
                status: "fail",
                message: "Room not found",
            });
        }

        if (room.host_id.toString() !== host_id.toString()) {
            return res.status(403).json({
                status: "fail",
                message: "Only the host can switch the room video",
            });
        }

        if (room.source_type !== "youtube") {
            return res.status(400).json({
                status: "fail",
                message: "Video switching is only supported in YouTube watch party rooms",
            });
        }

        const cleanTitle = typeof youtube_title === "string" ? youtube_title.trim().slice(0, 160) : "";

        room.youtube_video_id = extractedId;
        room.youtube_title = cleanTitle;
        await room.save();

        try {
            await redisPub.publish(
                "realtime:room:events",
                JSON.stringify({
                    event: "room_video_changed",
                    roomId,
                    youtube_video_id: extractedId,
                    youtube_title: cleanTitle,
                })
            );
        } catch (pubError) {
            console.error("[room] Error publishing room_video_changed event to Valkey:", pubError.message);
        }

        return res.status(200).json({
            status: "success",
            message: "Room video updated successfully",
            data: {
                youtube_video_id: extractedId,
                youtube_title: cleanTitle,
            },
        });
    } catch (error) {
        console.error("Error in updateRoomVideo controller --> ", error.message);
        return res.status(500).json({
            status: "error",
            message: "Internal server error",
        });
    }
};