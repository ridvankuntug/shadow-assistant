package app.shadowassistant.android

/**
 * The update step (check, or download + install) of this process and its result, apart from any
 * screen (T64.7). The step's thread reports here, not to an [UpdateController]: a controller
 * [attach]es as its owner and gets the progress and the result; when MainActivity is recreated in
 * the same process (renderer crash → `recreate()`, a configuration change it does not handle)
 * the old controller [detach]es and the new one attaches to the same step, so the result is not
 * lost and no second check starts ("Busy"). A result that ends with no owner waits for the next
 * one ([attach] with `takeFinished`).
 *
 * Plain Kotlin (unit-tested without Android); main thread only. Holds the owner only between
 * [attach] and [detach] (MainActivity's `onDestroy`), so it never keeps a finished activity.
 * [A]: what the result carries for the next step (the found release, for "Güncelle").
 */
class UpdateJob<A : Any> {
    fun interface Owner<A : Any> {
        /** [finished]: the step ended with [view] (and leaves this job); else its progress. */
        fun onJob(view: UpdateView, available: A?, finished: Boolean)
    }

    /** What [attach] finds. */
    sealed interface Found<out A> {
        /** The step still runs and shows [view]; the owner gets the rest. */
        data class Running(val view: UpdateView) : Found<Nothing>

        /** The step ended with no owner: its result, handed over now. */
        data class Finished<A>(val view: UpdateView, val available: A?) : Found<A>
    }

    private var owner: Owner<A>? = null

    /** A step started and its result not yet handed over. */
    var active = false
        private set

    private var finished = false
    private var view: UpdateView = UpdateView.Idle
    private var available: A? = null

    /** Starts a step showing [view] for [owner]; [available] stays with its result. False while one is active. */
    fun begin(view: UpdateView, owner: Owner<A>, available: A? = null): Boolean {
        if (active) return false
        active = true
        finished = false
        this.view = view
        this.available = available
        this.owner = owner
        return true
    }

    /** Progress of the running step (ignored once it ended). */
    fun progress(view: UpdateView) {
        if (!active || finished) return
        this.view = view
        owner?.onJob(view, available, finished = false)
    }

    /**
     * The step ended. [view]: its result; null = nothing to show (the install session already
     * reported its own result to the screen). [available] replaces the one given at [begin].
     */
    fun finish(view: UpdateView?, available: A? = this.available) {
        if (!active || finished) return
        val to = owner
        if (view == null) {
            clear()
            return
        }
        if (to == null) {
            finished = true
            this.view = view
            this.available = available
            return
        }
        clear()
        to.onJob(view, available, finished = true)
    }

    /**
     * [owner] takes over the active step: null if there is none. A step that already ended is
     * handed over only with [takeFinished] (recreation); otherwise it is dropped (a user's new
     * "Güncellemeleri denetle" checks again instead of showing an old result).
     */
    fun attach(owner: Owner<A>, takeFinished: Boolean): Found<A>? {
        if (!active) return null
        if (finished) {
            val found = Found.Finished(view, available)
            clear()
            return if (takeFinished) found else null
        }
        this.owner = owner
        return Found.Running(view)
    }

    /** [owner] goes (its activity is destroyed): the step's reports wait for the next one. */
    fun detach(owner: Owner<A>) {
        if (this.owner === owner) this.owner = null
    }

    private fun clear() {
        active = false
        finished = false
        view = UpdateView.Idle
        available = null
        owner = null
    }
}
