package com.projx.app

import org.json.JSONArray
import org.json.JSONObject

/** Converts between `org.json` trees and the plain Map/List values that `BridgeRouter` uses. */
internal object JsonMaps {
    fun toMap(json: JSONObject): Map<String, Any?> =
        json.keys().asSequence().associateWith { key -> fromJson(json.get(key)) }

    fun toJson(map: Map<*, *>): JSONObject = JSONObject().apply {
        for ((key, value) in map) put(key.toString(), toJsonValue(value))
    }

    private fun fromJson(value: Any?): Any? = when (value) {
        JSONObject.NULL, null -> null
        is JSONObject -> toMap(value)
        is JSONArray -> List(value.length()) { index -> fromJson(value.get(index)) }
        else -> value
    }

    private fun toJsonValue(value: Any?): Any = when (value) {
        null -> JSONObject.NULL
        is Map<*, *> -> toJson(value)
        is List<*> -> JSONArray().apply { value.forEach { put(toJsonValue(it)) } }
        else -> value
    }
}
