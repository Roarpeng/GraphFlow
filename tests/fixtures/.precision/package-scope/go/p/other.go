package p

func other() int {
	helper := func() int { return 2 }
	return helper()
}
